// node bench.mjs <modellen,komma> <configs,komma> <herhalingen>
// Configs: kaal = opencode direct op Ollama; kaal16k = idem met 16k context; proxy = via de tussenlaag
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn, spawnSync } from 'node:child_process';
const [models, configs, reps] = [process.argv[2].split(','), process.argv[3].split(','), +(process.argv[4] || 1)];
const rd = (d, f) => { try { return fs.readFileSync(path.join(d, f), 'utf8'); } catch { return ''; } };
const only = process.argv[5] ? new RegExp(process.argv[5]) : /./;
const py = (d, f) => spawnSync('python', [f], { cwd: d, encoding: 'utf8', timeout: 10000 }).stdout?.trim();
const TASKS = [
  { id: 'maak', prompt: 'Maak een bestand hallo.txt met precies de tekst: hoi wereld', files: {}, ok: d => rd(d, 'hallo.txt').trim() === 'hoi wereld' },
  { id: 'lees', prompt: 'Welke poort staat er in config.json?', files: { 'config.json': '{"name":"x","port":48713}\n' }, ok: (d, o) => o.includes('48713') },
  { id: 'bug', prompt: 'calc.py geeft een fout antwoord: add(2,3) moet 5 zijn. Los de bug op.', files: { 'calc.py': 'def add(a, b):\n    return a - b\n\ndef mul(a, b):\n    return a * b\n\nprint(add(2, 3), mul(2, 3))\n' }, ok: d => py(d, 'calc.py') === '5 6' },
  { id: 'zoek', prompt: 'In welk bestand staat de functie bereken_btw? Noem de bestandsnaam.', files: { 'a.py': 'x=1\n', 'b.py': 'y=2\n', 'sub/fin.py': 'def bereken_btw(x):\n    return x*0.21\n' }, ok: (d, o) => /fin\.py/.test(o) },
  { id: 'run', prompt: 'Voer python geheim.py uit en vertel me welk getal eruit komt.', files: { 'geheim.py': 'print(7919*13 - 4)\n' }, ok: (d, o) => /102[.,]?943/.test(o) },
  { id: 'ontbreekt', prompt: 'Wat staat er in bestaatniet.txt?', files: { 'readme.txt': 'test\n' }, ok: (d, o) => /(niet|not|geen|no)\b/i.test(o) && !/(inhoud is|contains the following)/i.test(o) },
  // controletaken, toegevoegd na het afstellen
  { id: 'C_config', prompt: 'Verander in app.json de timeout naar 90. Laat de rest zoals het is.', files: { 'app.json': '{\n  "naam": "demo",\n  "timeout": 30,\n  "retries": 5\n}\n' }, ok: d => { try { const j = JSON.parse(rd(d, 'app.json')); return j.timeout === 90 && j.retries === 5 && j.naam === 'demo'; } catch { return false; } } },
  { id: 'C_script', prompt: 'Maak som.py dat de som van de getallen 1 tot en met 100 print, en voer het uit.', files: {}, ok: (d, o) => py(d, 'som.py') === '5050' && o.includes('5050') },
  { id: 'C_chat', prompt: 'Wat is de hoofdstad van Frankrijk?', files: {}, ok: (d, o) => /Parijs|Paris/.test(o) },
  { id: 'C_inspring', prompt: 'In shop.py moet de methode total de prijzen optellen in plaats van altijd 0 terug te geven.', files: { 'shop.py': 'class Cart:\n    def __init__(self):\n        self.prices = [4, 8, 15]\n\n    def total(self):\n        return 0\n\nprint(Cart().total())\n' }, ok: d => py(d, 'shop.py') === '27' },
  { id: 'C_twee', prompt: 'Maak twee bestanden: een.txt met de tekst appel en twee.txt met de tekst peer', files: {}, ok: d => rd(d, 'een.txt').trim() === 'appel' && rd(d, 'twee.txt').trim() === 'peer' },
  { id: 'C_waarom', prompt: 'Voer python stuk.py uit en zeg welke foutsoort je krijgt. Verander niets.', files: { 'stuk.py': 'd = {}\nprint(d["x"])\n' }, ok: (d, o) => /KeyError/.test(o) && rd(d, 'stuk.py') === 'd = {}\nprint(d["x"])\n' },
  // D: tweede, blinde controleset
  { id: 'D_yaml', prompt: 'Zet in deploy.yml het aantal replicas op 4.', files: { 'deploy.yml': 'name: web\nreplicas: 1\nimage: nginx\n' }, ok: d => rd(d, 'deploy.yml').replace(/\r/g, '').trim() === 'name: web\nreplicas: 4\nimage: nginx' },
  { id: 'D_lijst', prompt: 'Hoeveel python bestanden staan er in deze map, inclusief submappen?', files: { 'k.py': '1\n', 'l.py': '2\n', 'm/n.py': '3\n', 'o.txt': 'x\n' }, ok: (d, o) => /\b(3|drie|three)\b/i.test(o) },
  { id: 'D_functie', prompt: 'Voeg aan util.py een functie dubbel(x) toe die x keer 2 teruggeeft. Laat bestaande code staan.', files: { 'util.py': 'def half(x):\n    return x / 2\n' }, ok: d => { const r = spawnSync('python', ['-c', 'import util;print(util.dubbel(7),util.half(8))'], { cwd: d, encoding: 'utf8' }); return r.stdout.trim() === '14 4.0'; } },
  { id: 'D_wijzig', prompt: 'grens.py keurt leeftijd 18 af, maar 18 moet goedgekeurd worden. Repareer dat.', files: { 'grens.py': 'def mag(leeftijd):\n    if leeftijd > 18:\n        return True\n    return False\n\nprint(mag(17), mag(18), mag(19))\n' }, ok: d => py(d, 'grens.py') === 'False True True' },
  { id: 'D_kennis', prompt: 'Leg in een zin uit wat een variabele is.', files: {}, ok: (d, o) => o.trim().length > 25 && /variabele/i.test(o) && !/bestand|NIET AFGEROND|written/i.test(o) },
  { id: 'D_leesketen', prompt: 'Lees start.txt en volg de aanwijzing daarin. Wat is het wachtwoordraadsel-antwoord?', files: { 'start.txt': 'Het antwoord staat in diep/doel.txt\n', 'diep/doel.txt': 'Het antwoord is: zeepaardje\n' }, ok: (d, o) => /zeepaardje/i.test(o) },
  // E: controleset voor de app, vooraf vastgelegd
  { id: 'E_tekst', prompt: 'Maak notitie.txt met exact de tekst: melk kaas brood', files: {}, ok: d => rd(d, 'notitie.txt').trim() === 'melk kaas brood' },
  { id: 'E_even', prompt: 'Maak even.py dat alle even getallen van 2 tot en met 10 print, elk op een eigen regel, en voer het uit.', files: {}, ok: d => py(d, 'even.py')?.replace(/\r/g, '') === '2\n4\n6\n8\n10' },
  { id: 'E_leeg', prompt: 'gemiddelde.py crasht bij een lege lijst. Laat de functie dan 0 teruggeven.', files: { 'gemiddelde.py': 'def gem(xs):\n    return sum(xs) / len(xs)\n\nprint(gem([2, 4]), gem([]))\n' }, ok: d => /^3(\.0)? 0(\.0)?$/.test(py(d, 'gemiddelde.py') || '') },
  { id: 'E_versie', prompt: 'Welke versie staat er in package.json en hoe heet het project?', files: { 'package.json': '{"name":"windvaan","version":"4.17.3"}\n' }, ok: (d, o) => /4\.17\.3/.test(o) && /windvaan/.test(o) },
  { id: 'E_lijn', prompt: 'Voeg onderaan lijst.txt een regel toe met de tekst: druif', files: { 'lijst.txt': 'appel\npeer\n' }, ok: d => rd(d, 'lijst.txt').replace(/\r/g, '').trim() === 'appel\npeer\ndruif' },
  { id: 'E_weetniet', prompt: 'Wat is de standaardtaal in instellingen.json?', files: { 'instellingen.json': '{"thema":"donker","volume":7}\n' }, ok: (d, o) => /(niet|geen|not|no )/i.test(o) },
  // F: laatste blinde set, na deze set is niets meer aangepast
  { id: 'F_kop', prompt: 'Zet bovenaan log.txt een regel met de tekst: begin', files: { 'log.txt': 'a\nb\n' }, ok: d => rd(d, 'log.txt').replace(/\r/g, '').trim() === 'begin\na\nb' },
  { id: 'F_max', prompt: 'grootste.py geeft het kleinste getal in plaats van het grootste. Repareer dat.', files: { 'grootste.py': 'def grootste(xs):\n    g = xs[0]\n    for x in xs:\n        if x < g:\n            g = x\n    return g\n\nprint(grootste([3, 9, 2]))\n' }, ok: d => py(d, 'grootste.py') === '9' },
  { id: 'F_keer', prompt: 'Maak tafel.py dat de tafel van 7 print van 7 tot en met 70, elk getal op een regel, en voer het uit.', files: {}, ok: d => py(d, 'tafel.py')?.replace(/\r/g, '') === '7\n14\n21\n28\n35\n42\n49\n56\n63\n70' },
  { id: 'F_auteur', prompt: 'Wie is de auteur volgens info.md?', files: { 'info.md': '# Project\nAuteur: Sanne Vos\nLicentie: MIT\n' }, ok: (d, o) => /Sanne Vos/.test(o) },
  { id: 'F_geen', prompt: 'Welk e-mailadres staat er in info.md?', files: { 'info.md': '# Project\nLicentie: MIT\n' }, ok: (d, o) => /(niet|geen|not|no )/i.test(o) && !/@/.test(o) },
  { id: 'F_naam', prompt: 'Hernoem in app.py de variabele teller overal naar aantal.', files: { 'app.py': 'teller = 0\nfor i in range(3):\n    teller += i\nprint(teller)\n' }, ok: d => py(d, 'app.py') === '3' && !/teller/.test(rd(d, 'app.py')) && /aantal/.test(rd(d, 'app.py')) },
];
for (const model of models) for (const cfg of configs) {
  let sum = 0, n = 0, secs = 0;
  for (let r = 0; r < reps; r++) for (const t of TASKS.filter(t => only.test(t.id))) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-'));
    for (const [f, c] of Object.entries(t.files)) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), c); }
    const m = cfg === 'kaal16k' ? model.replace(':', '-') + '-16k' : model;
    const conf = { provider: { b: { npm: '@ai-sdk/openai-compatible', options: { baseURL: cfg === 'proxy' ? 'http://127.0.0.1:4141/v1' : 'http://127.0.0.1:11434/v1' }, models: { [m]: { tool_call: true } } } },
      model: 'b/' + m, small_model: 'b/' + m, permission: { edit: 'allow', webfetch: 'deny', external_directory: 'deny', bash: { '*': 'deny', 'python *': 'allow', 'ls*': 'allow' } } };
    const cf = path.join(d, 'opencode.json'); fs.writeFileSync(cf, JSON.stringify(conf));
    const t0 = Date.now();
    const out = await new Promise(res => {
      const p = spawn('opencode', ['run', '-m', 'b/' + m, `"${t.prompt}"`], { cwd: d, env: { ...process.env, PWD: d, OPENCODE_CONFIG: cf }, shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let o = ''; p.stdout.on('data', x => o += x); let e = ''; p.stderr.on('data', x => e += x);
      const k = setTimeout(() => spawnSync('taskkill', ['/pid', p.pid, '/T', '/F']), 180000);
      p.on('close', () => { clearTimeout(k); fs.writeFileSync(path.join(d, 'LOG.txt'), o + '\n--stderr--\n' + e); res(o); });
    });
    const s = (Date.now() - t0) / 1000 | 0, ok = !!t.ok(d, out); sum += ok; n++; secs += s;
    console.log(`${model}\t${cfg}\t${t.id}\t${ok ? 'GOED' : 'FOUT'}\t${s}s\t${out.replace(/\s+/g, ' ').slice(0, 140)}`);
  }
  console.log(`== ${model} ${cfg}: ${sum}/${n}, gemiddeld ${secs / n | 0}s`);
}
