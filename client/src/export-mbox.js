import { tr } from './i18n.js';
// Export du courrier en .mbox (docs/confidentialite-persistante.md) : avant que le serveur
// n'efface le courrier arrivé à échéance, l'appareil en garde une copie LISIBLE, hors de
// Comet. Le format mbox (RFC 4155) s'ouvre dans Thunderbird, Apple Mail, Evolution…
//
// ⚠️ Le fichier produit est EN CLAIR : c'est voulu (c'est une archive personnelle), et
// l'interface le dit avant de l'enregistrer.

const MOIS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const JOURS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const deux = (n) => String(n).padStart(2, '0');

/** Date SQLite (UTC, « AAAA-MM-JJ HH:MM:SS ») ou ISO → Date. */
export function dateDe(s) {
  if (!s) return new Date(0);
  const t = String(s);
  const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : `${t.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? new Date(0) : d;
}

// Ligne de séparation mbox : « From adresse Thu Jan  2 15:04:05 2025 » (asctime, UTC).
const asctime = (d) => `${JOURS[d.getUTCDay()]} ${MOIS[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, ' ')} ${deux(d.getUTCHours())}:${deux(d.getUTCMinutes())}:${deux(d.getUTCSeconds())} ${d.getUTCFullYear()}`;
// En-tête Date (RFC 5322), en UTC.
const rfc5322 = (d) => `${JOURS[d.getUTCDay()]}, ${d.getUTCDate()} ${MOIS[d.getUTCMonth()]} ${d.getUTCFullYear()} ${deux(d.getUTCHours())}:${deux(d.getUTCMinutes())}:${deux(d.getUTCSeconds())} +0000`;

// Encodage d'un en-tête non ASCII (RFC 2047), découpé pour rester sous 76 caractères.
function enTete(texte) {
  const s = String(texte ?? '').replace(/[\r\n]+/g, ' ');
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const octets = new TextEncoder().encode(s);
  const morceaux = [];
  let i = 0;
  while (i < octets.length) {
    let fin = Math.min(i + 45, octets.length);
    while (fin < octets.length && (octets[fin] & 0xc0) === 0x80) fin--; // ne pas couper un caractère
    let bin = '';
    for (const o of octets.subarray(i, fin)) bin += String.fromCharCode(o);
    morceaux.push(`=?UTF-8?B?${btoa(bin)}?=`);
    i = fin;
  }
  return morceaux.join('\n ');
}

const adresse = (p) => {
  if (!p) return '';
  const e = String(p.email || p).replace(/[\r\n<>]/g, '');
  const n = p.displayName ? String(p.displayName).replace(/[\r\n"]/g, '') : '';
  return n ? `${enTete(`"${n}"`)} <${e}>` : `<${e}>`;
};

/**
 * Un message déchiffré → une entrée mbox.
 * @param m { from, to, cc, sentAt, subject, body, attachments, signature }
 */
export function entreeMbox(m) {
  const d = dateDe(m.sentAt);
  const de = String(m.from?.email || 'inconnu').replace(/\s/g, '');
  const lignes = [
    `From ${de} ${asctime(d)}`,
    `From: ${adresse(m.from)}`,
    ...(m.to?.length ? [`To: ${m.to.map(adresse).join(', ')}`] : []),
    ...(m.cc?.length ? [`Cc: ${m.cc.map(adresse).join(', ')}`] : []),
    `Subject: ${enTete(m.subject || tr("(sans objet)"))}`,
    `Date: ${rfc5322(d)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: 8bit',
    ...(m.signature ? [`X-Comet-Signature: ${m.signature}`] : []),
    '',
  ];
  let corps = String(m.body ?? '');
  const pj = (m.attachments || []).map((a) => a?.filename).filter(Boolean);
  if (pj.length) corps += tr("\n\n— Pièces jointes non incluses dans cette archive : {v1}", { v1: pj.join(', ') });
  // « mboxrd » : toute ligne qui commence par « From  » (même précédée de >) prend un >
  // de plus, pour ne pas être lue comme le début d'un message.
  const texte = corps.replace(/\r\n?/g, '\n').split('\n').map((l) => (/^>*From /.test(l) ? `>${l}` : l));
  return `${lignes.join('\n')}\n${texte.join('\n')}\n\n`;
}

export const mbox = (messages) => messages.map(entreeMbox).join('');
