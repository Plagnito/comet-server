// La page d'accueil du relais : dit à la personne qui l'installe si c'est bon, et sinon quoi
// faire. Elle est publique : elle ne donne ni adresse, ni nombre de messages.
const CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const ETATS = {
  bon: ['Le relais est prêt', 'Il ne reste qu’à lui envoyer le courrier du domaine : dans Cloudflare, <b>Email Routing</b>, règle « toutes les adresses » (<i>catch-all</i>), action <b>Send to a Worker</b>, puis ce relais.',
    'The relay is ready', 'Last step: in Cloudflare, <b>Email Routing</b>, set the <b>catch-all</b> rule to <b>Send to a Worker</b> and pick this relay.'],
  absent: ['Il manque le code d’installation', 'Copiez-le depuis Crymios, puis collez-le dans Cloudflare : ce Worker, <b>Settings</b>, <b>Variables and Secrets</b>, <b>CODE_INSTALLATION</b>.',
    'The setup code is missing', 'Copy it from Crymios, then paste it in Cloudflare: this Worker, <b>Settings</b>, <b>Variables and Secrets</b>, <b>CODE_INSTALLATION</b>.'],
  faux: ['Le code d’installation est incomplet', 'Il a sans doute été coupé en le copiant. Recopiez-le en entier avec le bouton <b>Copier</b> de Crymios. En attendant, aucun courrier n’est perdu : les expéditeurs réessaient.',
    'The setup code is incomplete', 'It was probably cut while copying. Copy it again with the <b>Copy</b> button in Crymios. No mail is lost meanwhile: senders retry.'],
};

export function page(code, valide) {
  const etat = valide ? 'bon' : String(code || '').trim() ? 'faux' : 'absent';
  const [t, d, te, de] = ETATS[etat];
  return new Response(`<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex">
<title>Relais de courrier Crymios</title>
<style>body{font:17px/1.6 system-ui,sans-serif;max-width:36rem;margin:12vh auto;padding:0 1.25rem;color:#1c2333;background:#fff}h1{font-size:1.6rem;line-height:1.25}section+section{margin-top:2.5rem;padding-top:1.5rem;border-top:1px solid #d9deea;color:#4a5368}h2{font-size:1.1rem}@media(prefers-color-scheme:dark){body{background:#10141f;color:#e8ecf6}section+section{border-color:#2b3348;color:#aab3c8}}</style>
<section data-etat="${etat}"><h1>${t}</h1><p>${d}</p></section><section lang="en"><h2>${te}</h2><p>${de}</p></section></html>`,
  { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' } });
}
