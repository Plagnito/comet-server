// Banc : un relais local neuf, et de quoi lui livrer du courrier comme le ferait Cloudflare.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { generateKeyPair, exportPublicKey, creerIdentiteSignature } from '../../client/src/crypto.js';
import { codeInstallation, relaisCourrier, ouvrirMessageRelais } from '../../client/src/relais-courrier.js';

const RACINE = fileURLToPath(new URL('..', import.meta.url));
const portLibre = () => new Promise((ok, non) => {
  const s = createServer().once('error', non).listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); });
});

export async function personne() {
  const paire = await generateKeyPair();
  const rsa = await exportPublicKey(paire);
  const identite = await creerIdentiteSignature(paire.privateKey);
  return { privee: paire.privateKey, rsa, identite, code: await codeInstallation(rsa, identite) };
}

export async function lancerRelais(vars = {}) {
  const [port, inspecteur] = [await portLibre(), await portLibre()];
  const dossier = mkdtempSync(join(tmpdir(), 'crymios-relais-'));
  const args = [join(RACINE, 'node_modules/wrangler/bin/wrangler.js'), 'dev', '--ip', '127.0.0.1', '--port', port, '--inspector-port', inspecteur,
    '--persist-to', dossier, '--show-interactive-dev-session=false', ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}:${v}`])];
  const p = spawn(process.execPath, args.map(String), { cwd: RACINE, env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' } });
  let journal = '';
  for (const f of [p.stdout, p.stderr]) f.on('data', (d) => { journal += d; });
  const url = `http://127.0.0.1:${port}`;
  const arreter = async () => {
    const fini = new Promise((r) => { if (p.exitCode !== null) r(); else p.once('exit', r); });
    // wrangler a un enfant (workerd) : sous Windows, tuer le parent seul le laisserait tourner.
    if (process.platform === 'win32') { try { execFileSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* déjà parti */ } } else p.kill('SIGTERM');
    await fini;
    try { rmSync(dossier, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* dossier temporaire */ }
  };
  const limite = Date.now() + 45_000;
  for (;;) {
    if (await fetch(url).then((r) => r.ok, () => false)) break;
    if (p.exitCode !== null || Date.now() > limite) { await arreter(); throw new Error(`le relais n'a pas démarré :\n${journal}`); }
    await new Promise((r) => setTimeout(r, 150));
  }
  return {
    url, arreter, journal: () => journal,
    appareil: (qui, id = randomBytes(16).toString('hex')) => Object.assign(relaisCourrier({ url, identite: qui.identite, appareil: id }), { id }),
    livrer: ({ de = 'zoe@exemple.org', vers = 'lea@acme.test', brut }) =>
      fetch(`${url}/cdn-cgi/local/email?${new URLSearchParams({ from: de, to: vers })}`, { method: 'POST', body: brut }),
  };
}

export function courriel({ id = `<${randomBytes(8).toString('hex')}@exemple.org>`, objet = 'Bonjour', corps = 'Un petit mot.', de = 'zoe@exemple.org', vers = 'lea@acme.test', recu = '' } = {}) {
  return `${recu}From: Zoé <${de}>\r\nTo: ${vers}\r\n${id ? `Message-ID: ${id}\r\n` : ''}Date: Tue, 22 Dec 2026 10:00:00 +0100\r\nSubject: ${objet}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${corps}\r\n`;
}

/** Relève tout, déchiffre, et accuse si demandé. */
export async function relever(appareil, qui, { accuser = false } = {}) {
  const { messages } = await appareil.lister();
  const lus = [];
  for (const m of messages) lus.push({ ...m, ...(await ouvrirMessageRelais(m, await appareil.telecharger(m.id), qui.privee)) });
  if (accuser && lus.length) await appareil.accuser(lus.map((m) => m.id));
  return lus.map((m) => ({ ...m, texte: new TextDecoder().decode(m.brut) }));
}
