// Gestionnaire du canal chiffré vers la box maison, pour l'application (web et bureau).
//
// Une fois la clé de la box certifiée par le propriétaire, les lectures et modifications du
// courrier passent par ce canal : le serveur central ne voit plus que des octets chiffrés.
// À la maison, l'application de bureau joint la box directement sur le réseau local ;
// ailleurs (ou dans un navigateur), le canal passe par le relais du central.
//
// Tant que le canal n'est pas ouvert, rien ne change : les requêtes partent au central,
// qui sait encore relayer à la box en clair (étape 1).
import { api, getToken, definirTransportBox } from './api.js';
import { ouvrirCanalBox, certificatValide } from './canalbox.js';
import { tr } from './i18n.js';

const CLE_ADRESSES = (cle) => `comet.box.adresses:${cle}`;
const ecouteurs = new Set();
let etat = { mode: 'aucun' }; // aucun | non-verifie | connexion | relais | local | hors-ligne
let canal = null;
let actif = false;
let minuterie = null;
let essais = 0;

function publier(e) {
  etat = { ...e };
  for (const f of ecouteurs) f(etat);
  if (e.mode === 'relais' || e.mode === 'local') window.dispatchEvent(new CustomEvent('comet:box', { detail: 'canal' }));
}

export const etatCanalBox = () => etat;
export function suivreCanalBox(f) { ecouteurs.add(f); f(etat); return () => ecouteurs.delete(f); }

/** Transport du pont de bureau (window.cometDesktop.canalLocal) au format attendu par canalbox. */
async function transportLocal(adresse) {
  const pont = window.cometDesktop?.canalLocal;
  if (!pont) return null;
  const id = await pont.ouvrir(adresse);
  let detacher = [];
  return {
    envoyer: (t) => pont.envoyer(id, t),
    fermer: () => { pont.fermer(id); for (const d of detacher) d(); },
    brancher({ surTrame, surFin }) {
      detacher = [
        pont.surTrame((i, t) => { if (i === id) surTrame(new Uint8Array(t)); }),
        pont.surFin((i, code) => { if (i === id) { for (const d of detacher) d(); surFin(code); } }),
      ];
    },
  };
}

function urlRelais() {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/api/box/canal`;
}

async function tenter({ user, identite }) {
  const { box } = await api.get('/box');
  if (!box) { publier({ mode: 'aucun' }); return false; }
  const verifie = await certificatValide({ userId: user.id, cleCanal: box.cleCanal, certificat: box.certificat, identitePublique: identite.publicKey });
  if (!verifie) { publier({ mode: 'non-verifie', box }); return false; }
  publier({ mode: 'connexion', box });

  // 1. Le réseau local, si l'on sait où est la box et que l'application peut l'atteindre.
  let adresses = [];
  try { adresses = JSON.parse(localStorage.getItem(CLE_ADRESSES(box.cleCanal)) || '[]'); } catch { /* */ }
  if (window.cometDesktop?.canalLocal) {
    for (const adresse of adresses) {
      try {
        const t = await transportLocal(adresse);
        canal = await ouvrirCanalBox({ cleBoxAttendue: box.cleCanal, identite, transport: t });
        publier({ mode: 'local', box, adresse });
        return true;
      } catch { /* pas à la maison, ou adresse changée : on essaie la suivante */ }
    }
  }
  // 2. Le relais du central.
  if (!box.connectee) { publier({ mode: 'hors-ligne', box }); return false; }
  canal = await ouvrirCanalBox({ cleBoxAttendue: box.cleCanal, identite, transport: { url: urlRelais(), token: getToken() } });
  publier({ mode: 'relais', box });
  // La box dit où la trouver sur son réseau : la prochaine fois, à la maison, on ira droit.
  canal.requete('reseau').then((r) => {
    try { localStorage.setItem(CLE_ADRESSES(box.cleCanal), JSON.stringify(r.adresses || [])); } catch { /* */ }
  }).catch(() => {});
  return true;
}

function planifier(contexte, ms) {
  clearTimeout(minuterie);
  minuterie = setTimeout(() => boucle(contexte), ms);
}

async function boucle(contexte) {
  if (!actif) return;
  let ok = false;
  try { ok = await tenter(contexte); } catch { ok = false; }
  if (!actif) { canal?.fermer(); return; }
  if (!ok) {
    canal = null;
    definirTransportBox(null);
    essais += 1;
    planifier(contexte, Math.min(5_000 * 2 ** Math.min(essais, 4), 60_000));
    return;
  }
  essais = 0;
  const c = canal;
  definirTransportBox(async (methode, chemin, corps) => c.http(methode, chemin, corps));
  c.surFermeture(() => {
    if (canal !== c) return;
    canal = null;
    definirTransportBox(null);
    if (actif) { publier({ ...etat, mode: 'connexion' }); planifier(contexte, 2_000); }
  });
  // Passé par le relais alors que l'on pourrait être à la maison : on retente le réseau
  // local de temps en temps (l'ordinateur portable rentre du bureau).
  if (etat.mode === 'relais' && window.cometDesktop?.canalLocal) {
    setTimeout(() => { if (canal === c && actif) { c.fermer(); } }, 10 * 60_000);
  }
}

/** Démarre (ou redémarre) le canal pour ce compte. À appeler quand l'identité est ouverte. */
export function demarrerCanalBox({ user, identite }) {
  arreterCanalBox();
  if (!user?.id || !identite?.privee) return;
  actif = true;
  essais = 0;
  boucle({ user, identite });
}

export function arreterCanalBox() {
  actif = false;
  clearTimeout(minuterie);
  definirTransportBox(null);
  canal?.fermer();
  canal = null;
}

/** Requête d'administration de la box (stockage, sauvegarde) : seulement par le canal chiffré. */
export async function requeteBox(op, params) {
  if (!canal) throw new Error(tr("Le canal chiffré vers la box n'est pas ouvert."));
  return canal.requete(op, params, 120_000);
}
