// Keuzes per aanbieder, zodat ze een herstart of andere browser overleven (een bestand per gebruiker in de servicemodus).
import fs from 'node:fs';

export function open(FILE) {
  let data = { provider: '', per: {} };
  try { const d = JSON.parse(fs.readFileSync(FILE, 'utf8')); if (d && typeof d.per === 'object' && d.per) data = { provider: String(d.provider || ''), per: d.per }; } catch {}
  return {
    all: () => data,
    set(provider, v = {}) {
      const p = { ...data.per[provider] };
      for (const k of ['model', 'typed']) if (typeof v[k] === 'string') p[k] = v[k].trim().slice(0, 200);
      if (Number.isInteger(v.max)) p.max = Math.min(999, Math.max(0, v.max));
      data = { provider, per: { ...data.per, [provider]: p } };
      fs.mkdirSync(FILE.replace(/[\\/][^\\/]+$/, ''), { recursive: true }); fs.writeFileSync(FILE + '.tmp', JSON.stringify(data, null, 1)); fs.renameSync(FILE + '.tmp', FILE);
    },
  };
}
