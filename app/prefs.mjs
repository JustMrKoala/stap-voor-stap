// Keuzes per aanbieder, zodat ze een herstart of andere browser overleven.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FILE = path.join(process.env.DATA_DIR || path.join(process.env.APPDATA || os.homedir(), 'stap-voor-stap'), 'voorkeuren.json');
let data = { provider: '', per: {} };
try { const d = JSON.parse(fs.readFileSync(FILE, 'utf8')); if (d && typeof d.per === 'object' && d.per) data = { provider: String(d.provider || ''), per: d.per }; } catch {}
export const all = () => data;
export function set(provider, v = {}) {
  const p = { ...data.per[provider] };
  for (const k of ['model', 'typed']) if (typeof v[k] === 'string') p[k] = v[k].trim().slice(0, 200);
  if (Number.isInteger(v.max)) p.max = Math.min(999, Math.max(0, v.max));
  data = { provider, per: { ...data.per, [provider]: p } };
  fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(FILE + '.tmp', JSON.stringify(data, null, 1)); fs.renameSync(FILE + '.tmp', FILE);
}
