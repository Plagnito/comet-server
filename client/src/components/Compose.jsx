import { useEffect, useRef, useState } from 'react';
import { api, getToken } from '../api.js';
import { useAuth } from '../auth.jsx';
import { encryptMessage, normalizeEmail, signerContenu, verifierClesDestinataires } from '../crypto.js';
import { offerFile, newTransferId, newFileKey, encryptAttachment } from '../p2p.js';
import { sendMail } from '../outbox.js';
import { descripteurAEmettre, planDepot, adressesParDepot } from '../depot-app.js';
import { stripImageMetadata } from '../images.js';
import { verifierDestinatairesFederes, cleSignatureRetenue, retenirCleSignature, estCertifiee, marquerCertifiee, aClePQVue, marquerClePQVue } from '../federation.js';
import Icon from './Icon.jsx';
import { partagerParLaBox } from '../fichiers-box.js';
import ChoisirFichierPartage from './ChoisirFichierPartage.jsx';
import { estMaison } from '../domaines.js';
import { verifierDestinatairesJournal, teteAPartager, garderAlertes } from '../transparence-client.js';
import { tr, locale, unite, trServeur } from '../i18n.js';

const MAX_FILE = 50 * 1024 * 1024; // 50 Mo
const fmtSize = (n) => (n < 1024 ? `${n} ${unite('o')}` : n < 1048576 ? `${(n / 1024).toFixed(0)} ${unite('Ko')}` : `${(n / 1048576).toFixed(1)} ${unite('Mo')}`);

const splitAddr = (s) => String(s || '').split(/[,;]+/).map((x) => x.trim()).filter(Boolean);
const nomFournisseur = (a) => ({ gmail: tr("Gmail"), outlook: tr("Outlook") }[a.provider] || tr("compte relié"));
// Une adresse « externe » = une vraie adresse e-mail hors du domaine interne comet.mail.
// Ces destinataires ne sont pas chiffrables E2EE → ils partent via un compte mail connecté (SMTP).
// Une adresse maison (@crymios.mail comme @comet.mail) n'est jamais externe : elle part chiffrée.
const isExternalAddr = (e) => e.includes('@') && !estMaison(e);

export default function Compose({ init = {}, onClose, onSent, onDeferredSend }) {
  const { user, myPublicKey, signIdentity } = useAuth();
  const [to, setTo] = useState((init.to || []).join(', '));
  const [cc, setCc] = useState((init.cc || []).join(', '));
  const [showCc, setShowCc] = useState(!!(init.cc && init.cc.length));
  const [subject, setSubject] = useState(init.subject || '');
  const [body, setBody] = useState(init.body || (!init.draftId && user.signature ? `\n\n-- \n${user.signature}` : ''));
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [draftId, setDraftId] = useState(init.draftId || null);
  const [eph, setEph] = useState('off'); // off | burn | <seconds>
  const [schedule, setSchedule] = useState('off'); // off | 1h | tomorrow | custom
  const [schedAt, setSchedAt] = useState('');
  const [templates, setTemplates] = useState([]);
  // « Écrire un message » se réduit à À / Objet / corps / Envoyer ; les options avancées
  // (modèle, éphémère, envoi programmé) sont repliées derrière un bouton pour le geste courant.
  const [showOpts, setShowOpts] = useState(false);
  // Box maison reliée et en ligne : un fichier peut être partagé depuis elle, chiffré, par un lien.
  const [boxEnLigne, setBoxEnLigne] = useState(false);
  // Un élément de « Fichiers » partagé par un lien (docs/stockage-et-fichiers.md, lot 3).
  const [choixFichiers, setChoixFichiers] = useState(false);
  useEffect(() => { api.get('/box').then((r) => setBoxEnLigne(!!r?.box?.connectee)).catch(() => {}); }, []);
  async function partagerDepuisLaBox(fichier) {
    if (!fichier) return;
    setBusy(true);
    try {
      const p = await partagerParLaBox(fichier, { surProgres: (a, b) => setMsg(tr("Envoi chiffré vers votre box… {v1} %", { v1: Math.round((100 * a) / b) })) });
      setBody((b) => tr("{v1}\n\n{nom} ({v3}), hébergé sur ma box, chiffré, disponible 7 jours :\n{lien}\n", { v1: b.replace(/\s+$/, ''), nom: p.nom, v3: fmtSize(p.taille), lien: p.lien }));
      setMsg(tr("Lien ajouté au message. Le fichier reste sur votre box : il se télécharge tant qu’elle est allumée."));
    } catch (e) { setMsg(tr("Partage depuis la box impossible : {message}", { message: e.message })); }
    setBusy(false);
  }
  const [recent, setRecent] = useState([]);
  const [sugOpen, setSugOpen] = useState(false);
  const [extAccounts, setExtAccounts] = useState([]); // comptes mail connectés (envoi externe)
  const [relaisSortant, setRelaisSortant] = useState({ configured: false, addresses: [] });
  const outboundAttempt = useRef(null);
  const [extPicker, setExtPicker] = useState(null);   // { accounts, count, sample } | null
  const [aliases, setAliases] = useState([]);         // alias actifs = adresses « De » possibles (perso/pro)
  const [from, setFrom] = useState('');               // adresse d'émission ('' = email principal)
  // « De » peut désigner un compte relié (Gmail, Outlook…) : « compte:<id> ». Il envoie alors aux
  // destinataires hors Crymios ; la partie chiffrée part toujours de l'adresse Crymios.
  const compteChoisi = from.startsWith('compte:') ? Number(from.slice(7)) : null;
  const fromInterne = compteChoisi ? '' : from;
  const isDesktop = !!(typeof window !== 'undefined' && window.cometDesktop && window.cometDesktop.isDesktop);
  const [torrentOpt, setTorrentOpt] = useState({ enabled: false, retentionDays: 7, maxDownloads: 0 });
  const [torrentConfig, setTorrentConfig] = useState(null); // panneau post-envoi (rétention)
  useEffect(() => { if (isDesktop && window.cometDesktop.torrent) window.cometDesktop.torrent.get().then(setTorrentOpt).catch(() => {}); }, []);

  function scheduledAtValue() {
    if (schedule === 'off') return null;
    if (schedule === 'custom') return schedAt ? new Date(schedAt).toISOString() : null;
    if (schedule === '1h') return new Date(Date.now() + 3600000).toISOString();
    if (schedule === 'tomorrow') { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(8, 0, 0, 0); return d.toISOString(); }
    return null;
  }
  const [files, setFiles] = useState([]); // [{ file, transferId, key }]

  async function addFiles(list) {
    const next = [];
    for (const orig of list) {
      if (orig.size > MAX_FILE) {
        // > 50 Mo → transfert volumineux : hébergé sur le serveur (web-seed / un client BitTorrent),
        // NON chiffré (décision produit). L'avertissement est affiché dans le compositeur.
        next.push({ file: orig, transferId: newTransferId(), large: true });
        continue;
      }
      const file = await stripImageMetadata(orig); // retire EXIF/géoloc des images
      next.push({ file, transferId: newTransferId(), key: newFileKey(), stripped: file !== orig });
    }
    setFiles((f) => [...f, ...next]);
  }
  const removeFile = (id) => setFiles((f) => f.filter((x) => x.transferId !== id));

  useEffect(() => { api.get('/templates').then((r) => setTemplates(r.templates)).catch(() => {}); }, []);
  useEffect(() => { api.get('/users/recent-recipients').then((r) => setRecent(r.recipients || [])).catch(() => {}); }, []);
  useEffect(() => { api.get('/accounts').then((r) => setExtAccounts((r.accounts || []).filter((a) => a.enabled))).catch(() => {}); }, []);
  useEffect(() => { api.get('/aliases').then((r) => setAliases((r.aliases || []).filter((a) => a.active))).catch(() => {}); }, []);
  const [fedEtat, setFedEtat] = useState({ active: false }); // fédération entre serveurs Crymios
  useEffect(() => { api.get('/federation/etat').then(setFedEtat).catch(() => {}); }, []);

  function addRecipient(email) {
    const list = splitAddr(to);
    if (!list.map(normalizeEmail).includes(normalizeEmail(email))) setTo([...list, email].join(', '));
  }

  async function finishTorrent() {
    const days = Number(torrentConfig.retentionDays);
    const maxd = Number(torrentConfig.maxDownloads) || 0;
    // Applique la rétention côté serveur pour chaque fichier volumineux web-seedé.
    for (const it of torrentConfig.list) {
      try { await api.post('/attachments/config', { transferId: it.transferId, retentionDays: days, maxDownloads: maxd }); } catch {}
    }
    setTorrentConfig(null); onSent();
  }

  function applyTemplate(id) {
    const t = templates.find((x) => String(x.id) === String(id));
    if (!t) return;
    if (t.subject) setSubject(t.subject);
    setBody(t.body + (user.signature ? `\n\n-- \n${user.signature}` : ''));
  }

  const myEmail = normalizeEmail(user.email);

  function ephemeralPayload() {
    if (eph === 'off') return undefined;
    if (eph === 'burn') return { burnAfterRead: true };
    return { ttlSeconds: Number(eph) };
  }

  async function send(forcedExtId = null) {
    // Avertissement explicite : les fichiers > 50 Mo partent NON chiffrés (une seule fois,
    // pas lors du rappel après choix du compte externe).
    if (forcedExtId === null && files.some((f) => f.large)
      && !window.confirm(tr("Attention : les fichiers de plus de 50 Mo sont envoyés NON CHIFFRÉS. Ils sont hébergés sur le serveur et récupérables via un client BitTorrent ou un lien de téléchargement direct. Continuer ?"))) {
      return;
    }
    setMsg(''); setBusy(true);
    try {
      const allTo = splitAddr(to).map(normalizeEmail).join(',');
      const allCc = splitAddr(cc).map(normalizeEmail).join(',');
      if (!allTo && !allCc) { setMsg(tr("Ajoutez au moins un destinataire.")); setBusy(false); return; }

      // Résolution (étend les listes de diffusion + alias) → { email, publicKey }
      const toRes = await api.get(`/users/recipients?emails=${encodeURIComponent(allTo)}`);
      const ccRes = await api.get(`/users/recipients?emails=${encodeURIComponent(allCc)}`);
      const toEmails = toRes.recipients.map((r) => r.email);
      const ccEmails = ccRes.recipients.map((r) => r.email);
      const hasInternal = toEmails.length + ccEmails.length > 0;

      // ── Autres serveurs Comet (fédération) ───────────────────────────────
      // Un serveur Comet existe pour ces adresses mais l'échange est impossible (bloqué,
      // injoignable, clé douteuse) : on s'arrête. Surtout pas de repli en clair.
      const fedErrors = [...(toRes.federationErrors || []), ...(ccRes.federationErrors || [])];
      if (fedErrors.length) { setMsg(fedErrors.map((e) => `${e.adresse} : ${e.raison}`).join(' · ')); setBusy(false); return; }
      const federes = [...toRes.recipients, ...ccRes.recipients].filter((r) => r.federe);
      if (federes.length) {
        if (files.length || schedule !== 'off' || eph !== 'off') {
          setMsg(tr("Vers un autre serveur Crymios : texte chiffré uniquement pour l’instant (ni pièce jointe, ni programmation, ni autodestruction)."));
          setBusy(false); return;
        }
        // Attestation de chaque clé par le serveur du destinataire, vérifiée sur l'appareil.
        const verif = await verifierDestinatairesFederes(federes);
        if (verif.erreurs.length) { setMsg(verif.erreurs.join(' · ')); setBusy(false); return; }
        if (verif.avertissements.length && !window.confirm(tr("{v1}\n\nEnvoyer quand même ?", { v1: verif.avertissements.join('\n\n') }))) { setBusy(false); return; }
        // Serveur du destinataire injoignable : son serveur nous avait attesté cette clé, le
        // message attendra son retour. On le dit avant, pas après.
        const enAttente = federes.filter((r) => r.federe.injoignable);
        if (enAttente.length) {
          const lignes = enAttente.map((r) => tr("{email} : son serveur ne répond pas pour l’instant (clé vérifiée le {v2}).", { email: r.email, v2: new Date(r.federe.injoignable.attesteeLe).toLocaleDateString(locale()) }));
          const heures = enAttente[0].federe.injoignable.essaisPendantHeures;
          if (!window.confirm(tr("{v1}\n\nLe message partira dès que ce serveur répondra (nouvel essai pendant {heures} h, puis vous serez prévenu s’il n’a pas pu partir).\n\nEnvoyer ?", { v1: lignes.join('\n'), heures }))) { setBusy(false); return; }
        }
      }

      // ── Chaque destinataire (fédérés compris) : la clé est-elle signée par son identité ? ──
      // (docs/confidentialite-persistante.md §2) Avant tout envoi, externe compris : un
      // envoi à moitié parti puis bloqué serait pire qu'un refus net.
      const controle = await verifierClesDestinataires([...toRes.recipients, ...ccRes.recipients], { retenue: cleSignatureRetenue, certifie: estCertifiee, pqVue: aClePQVue });
      // ── …et figure-t-elle au journal public des clés de ce serveur ? (docs/transparence-cles.md)
      const journal = await verifierDestinatairesJournal([...toRes.recipients, ...ccRes.recipients], {
        obtenirPreuve: (email) => api.get(`/transparence/preuve?email=${encodeURIComponent(email)}`),
        obtenirCoherence: async (de, a) => (await api.get(`/transparence/coherence?de=${de}&a=${a}`)).preuve,
      });
      controle.erreurs.push(...journal.erreurs);
      // Une preuve d'équivoque (deux têtes signées incompatibles) se garde, comme l'alerte.
      if (journal.preuves.length) garderAlertes(myEmail, journal.erreurs, journal.preuves);
      controle.confirmations.push(...journal.confirmations);
      if (controle.erreurs.length) { setMsg(controle.erreurs.join(' · ')); setBusy(false); return; }
      if (controle.confirmations.length && !window.confirm(tr("{v1}\n\nEnvoyer quand même ?", { v1: controle.confirmations.join('\n\n') }))) { setBusy(false); return; }
      for (const r of controle.aRetenir) retenirCleSignature(r.adresse, r.cle, { remplacer: r.remplacer });
      for (const a of controle.certifiees) marquerCertifiee(a);
      for (const a of controle.pqCertifiees) marquerClePQVue(a);

      // Destinataires non Comet → routés via un compte mail connecté (SMTP).
      const externalTo = toRes.unknown.filter(isExternalAddr);
      const externalCc = ccRes.unknown.filter(isExternalAddr);
      const externalAddrs = [...externalTo, ...externalCc];
      // Restent les @comet.mail inconnus (fautes de frappe) : ni chiffrables ni externes → ignorés.
      const badInternal = [...toRes.unknown, ...ccRes.unknown].filter((e) => !isExternalAddr(e));
      const relaisFrom = relaisSortant.addresses.includes(from) ? from : relaisSortant.addresses[0];
      const useRelais = !forcedExtId && !compteChoisi && relaisSortant.configured && (relaisSortant.addresses.includes(from) || extAccounts.length === 0);
      if (externalAddrs.length && (files.length || schedule !== 'off' || eph !== 'off')) {
        setMsg(tr("Le courrier externe accepte actuellement le texte uniquement, sans programmation ni autodestruction. Retirez ces options avant l’envoi."));
        setBusy(false); return;
      }
      if (externalAddrs.length && !externalTo.length) {
        setMsg(tr("Ajoutez au moins une adresse externe dans le champ À.")); setBusy(false); return;
      }

      if (!hasInternal && externalAddrs.length === 0) {
        setMsg(tr("Aucun destinataire valide (adresse inconnue, liste vide ou jamais connecté).")); setBusy(false); return;
      }

      // Choix du compte d'envoi pour les destinataires externes.
      // Un compte relié choisi dans « De » : c'est lui qui envoie aux destinataires hors Crymios.
      let extAccountId = forcedExtId || compteChoisi;
      let extUnavailable = []; // externes non envoyés faute de compte connecté
      if (externalAddrs.length > 0 && !extAccountId && !useRelais) {
        if (extAccounts.length === 0) {
          // Aucun compte connecté : bloquant s'il n'y a QUE des externes, sinon on
          // envoie aux internes et on signale les externes laissés de côté.
          if (!hasInternal) {
            setMsg(tr("Pour écrire à {v1}, connectez d'abord un compte mail (Gmail, Outlook…) dans Paramètres.", { v1: externalAddrs[0] }));
            setBusy(false); return;
          }
          extUnavailable = externalAddrs;
        } else if (extAccounts.length === 1) {
          extAccountId = extAccounts[0].id;
        } else {
          setExtPicker({ accounts: extAccounts, count: externalAddrs.length, sample: externalAddrs[0] }); setBusy(false); return;
        }
      }

      // ── Envoi externe (SMTP via le compte connecté) ──────────────────────
      // D'abord, car l'envoi interne peut ouvrir un panneau interactif (torrent) qui interromprait le flux.
      let extNote = '';
      if (externalAddrs.length > 0 && useRelais) {
        const payload = { from: relaisFrom, to: externalTo, cc: externalCc, subject, text: body };
        const fingerprint = JSON.stringify(payload);
        if (outboundAttempt.current?.fingerprint !== fingerprint) outboundAttempt.current = { fingerprint, requestId: crypto.randomUUID() };
        await api.post('/outbound/send', { ...payload, requestId: outboundAttempt.current.requestId });
        extNote = tr("Pris en charge par le fournisseur d’envoi depuis {relaisFrom} pour {length} destinataire(s) externe(s)", { relaisFrom, length: externalAddrs.length });
      }
      if (externalAddrs.length > 0 && extAccountId) {
        const acct = extAccounts.find((a) => a.id === extAccountId);
        try {
          await api.post(`/accounts/${extAccountId}/send`, {
            to: externalTo.join(', '), cc: externalCc.join(', ') || undefined,
            subject, text: body, inReplyTo: init.inReplyTo || undefined,
          });
        } catch (e) { setMsg(tr("Envoi externe impossible : ") + (e.message || e)); setBusy(false); return; }
        extNote = tr("Mis en file pour {length} destinataire(s) externe(s) via {v2}", { length: externalAddrs.length, v2: acct ? acct.email : 'votre compte' })
          + (files.length ? tr(" (sans les pièces jointes, réservées au courrier interne chiffré)") : '');
      }

      // ── Envoi interne chiffré (E2EE) ─────────────────────────────────────
      let scheduled = false;
      if (hasInternal) {
        const pubKeysByEmail = { [myEmail]: myPublicKey };
        for (const r of [...toRes.recipients, ...ccRes.recipients]) pubKeysByEmail[r.email] = r.publicKey;

        // Destinataires hors ligne → repli serveur (le blob chiffré y est stocké jusqu'à leur connexion)
        const offlineEmails = [...toRes.recipients, ...ccRes.recipients].filter((r) => !r.online).map((r) => r.email);
        // Box maison (étape 3) : un destinataire servi par dépôt lit le message chez sa box, peut-
        // être bien plus tard ; ses pièces jointes passent donc par ce même repli chiffré.
        const parDepot = new Set(adressesParDepot({ moi: myEmail, destinataires: [...toRes.recipients, ...ccRes.recipients] }));
        const secoursEmails = [...toRes.recipients, ...ccRes.recipients].map((r) => r.email)
          .filter((e) => offlineEmails.includes(e) || parDepot.has(e.toLowerCase()));

        // Pièces jointes : chiffrées une fois → P2P (offre mémoire) + repli serveur si besoin
        const attachments = [];
        const largeList = []; // fichiers volumineux web-seedés (config rétention post-envoi)
        for (const f of files) {
          // Chaque tentative utilise une nouvelle capacité : un dépôt publié
          // ne peut être écrasé, même si l'envoi du message a ensuite échoué.
          const transferId = newTransferId();
          // Fichier > 50 Mo → transfert VOLUMINEUX : téléversé BRUT (non chiffré) en STREAM
          // vers le serveur, qui génère un .torrent web-seed. Le destinataire le récupère via
          // un client BitTorrent (sans pair requis) ou en téléchargement direct. Pas de P2P WebTorrent.
          if (f.large) {
            let up;
            try {
              const resp = await fetch('/api/attachments/large', {
                method: 'POST',
                headers: {
                  Authorization: 'Bearer ' + getToken(),
                  'Content-Type': 'application/octet-stream',
                  'X-Transfer-Id': transferId,
                  'X-Filename': encodeURIComponent(f.file.name),
                  'X-Mimetype': f.file.type || 'application/octet-stream',
                  'X-Size': String(f.file.size),
                  'X-Retention-Days': String(torrentOpt.retentionDays ?? 7),
                  'X-Max-Downloads': String(torrentOpt.maxDownloads || 0),
                },
                body: f.file, // le File est streamé depuis le disque (pas de chargement en RAM)
              });
              up = await resp.json().catch(() => null);
              if (!resp.ok) throw new Error(trServeur(up?.error) || `HTTP ${resp.status}`);
            } catch (e) {
              throw new Error(tr("Échec de l'envoi de « {name} » (fichier volumineux) : {v2}", { name: f.file.name, v2: e.message || e }));
            }
            if (!up?.torrent?.url) throw new Error(`Le serveur n'a pas pu préparer le torrent de « ${f.file.name} ».`);
            attachments.push({
              transferId, filename: f.file.name, size: f.file.size,
              mimetype: f.file.type || 'application/octet-stream', encrypted: false,
              webseed: { torrentUrl: up.torrent.url, downloadUrl: up.torrent.webSeed },
            });
            largeList.push({ infoHash: up.torrent.infoHash, transferId, filename: f.file.name, size: f.file.size });
            continue;
          }
          const buf = await f.file.arrayBuffer();
          const { ct, ivB64 } = await encryptAttachment(buf, f.key);
          offerFile(transferId, ct, ivB64);
          if (secoursEmails.length) {
            const fallback = await fetch('/api/attachments', {
              method: 'POST',
              headers: {
                Authorization: 'Bearer ' + getToken(),
                'Content-Type': 'application/octet-stream',
                'X-Transfer-Id': transferId, 'X-IV': ivB64,
                // Neutres, comme Android : le vrai nom et le vrai type voyagent DANS le contenu
                // chiffré et signé (attachments ci-dessous). Le serveur n'en a pas besoin pour
                // garder un blob chiffré ; les lui donner, c'était dire ce qu'on envoie.
                'X-Filename': 'fichier',
                'X-Mimetype': 'application/octet-stream',
                'X-Size': String(f.file.size), 'X-To': secoursEmails.join(','),
              },
              body: ct,
            });
            if (!fallback.ok) {
              const error = await fallback.json().catch(() => null);
              throw new Error(trServeur(error?.error) || tr("Échec du dépôt de « {name} » (HTTP {status}).", { name: f.file.name, status: fallback.status }));
            }
          }
          attachments.push({ transferId, filename: f.file.name, size: f.file.size, mimetype: f.file.type || 'application/octet-stream', key: f.key });
        }

        // Box maison (étape 3) : écrit à UNE personne, l'auteur qui a une box lui donne, DANS le
        // contenu chiffré et signé, le droit de déposer chez elle (depot-app.js). Rien si le
        // dépôt n'est pas actif sur la box : le message est alors exactement le même qu'avant.
        const autres = [...toRes.recipients, ...ccRes.recipients].filter((r) => r.email.toLowerCase() !== String(myEmail).toLowerCase());
        const descripteur = signIdentity && autres.length === 1 && !autres[0].federe
          ? await descripteurAEmettre({ pour: autres[0].email, identite: signIdentity, moi: myEmail })
          : null;
        const objet = descripteur ? { subject, body, attachments, depot: descripteur } : { subject, body, attachments };
        // Lot 2 du journal des clés : la dernière tête signée que cet appareil a vue voyage dans
        // le contenu chiffré ; le lecteur la compare à la sienne (transparence-client.js).
        const tete = teteAPartager();
        if (tete) objet.journal = tete;
        // Signé par l'auteur quand son identité est ouverte (docs/signature-auteur.md) : les
        // lecteurs signés sont exactement ceux pour qui la clé du message est enveloppée.
        const contenu = signIdentity
          ? await signerContenu(objet, { lecteurs: Object.keys(pubKeysByEmail), identite: signIdentity })
          : objet;
        const enc = await encryptMessage(contenu, pubKeysByEmail);
        const payload = {
          encrypted: true, to: toEmails, cc: ccEmails,
          ciphertext: enc.ciphertext, iv: enc.iv, keys: enc.keys,
          inReplyTo: init.inReplyTo || null, draftId, ephemeral: ephemeralPayload(),
          scheduledAt: scheduledAtValue(), fromEmail: fromInterne || undefined,
        };
        scheduled = !!payload.scheduledAt;
        // Et dans l'autre sens : un destinataire qui NOUS a donné un droit de dépôt reçoit chez
        // sa box. Seulement pour un message simple, ce que la box sait recevoir aujourd'hui.
        const plan = planDepot({
          moi: myEmail, nom: user.displayName, cleRsa: myPublicKey, cleSignature: signIdentity?.publicKey,
          destinataires: [...toRes.recipients, ...ccRes.recipients], a: toEmails, cc: ccEmails,
          simple: !largeList.length && !scheduled && !payload.ephemeral && !fromInterne,
          parent: init.inReplyTo || null,
        });
        if (plan) payload.depot = plan;

        // Envoi immédiat propre (aucun externe, aucun ignoré, aucun fichier volumineux) → fenêtre d'annulation.
        if (!scheduled && onDeferredSend && externalAddrs.length === 0 && badInternal.length === 0 && largeList.length === 0) {
          const undoData = { to: splitAddr(to), cc: splitAddr(cc), subject, body, inReplyTo: init.inReplyTo || null, draftId };
          onDeferredSend(payload, undoData);
          return;
        }

        const sent = await sendMail(payload);
        if (sent.queued) { setMsg(tr("Hors ligne — message interne mis en file d'attente (nouvel essai chaque minute).")); setTimeout(onSent, 1800); return; }
        // Fichier(s) volumineux web-seedés → régler conservation + nb max de téléchargements.
        if (largeList.length) {
          setTorrentConfig({ list: largeList, retentionDays: torrentOpt.retentionDays ?? 7, maxDownloads: torrentOpt.maxDownloads || '' });
          setBusy(false); return;
        }
      }

      // ── Bilan ────────────────────────────────────────────────────────────
      const notes = [];
      if (hasInternal) notes.push(tr("{v1} (chiffré)", { v1: scheduled ? 'Programmé' : 'Envoyé' }));
      if (extNote) notes.push(extNote);
      if (extUnavailable.length) notes.push(tr("Non envoyé à {v1} (aucun compte mail connecté — voir Paramètres)", { v1: extUnavailable.join(', ') }));
      if (badInternal.length) notes.push(tr("Ignoré : {v1}", { v1: badInternal.join(', ') }));
      if (extNote || extUnavailable.length || badInternal.length) { setMsg(notes.join(' · ')); setTimeout(onSent, 2400); }
      else onSent();
    } catch (e) {
      setMsg(e.message); setBusy(false);
    }
  }

  async function saveDraft() {
    setBusy(true);
    try {
      const allTo = splitAddr(to).map(normalizeEmail);
      const allCc = splitAddr(cc).map(normalizeEmail);
      const enc = await encryptMessage({ subject, body }, { [myEmail]: myPublicKey });
      const r = await api.post('/mail/draft', { id: draftId, to: allTo, cc: allCc, ciphertext: enc.ciphertext, iv: enc.iv, encKey: enc.keys[myEmail] });
      setDraftId(r.draftId);
      setMsg(tr("Brouillon chiffré enregistré."));
    } catch (e) { setMsg(e.message); }
    setBusy(false);
  }

  if (extPicker) {
    return (
      <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) { setExtPicker(null); setBusy(false); } }}>
        <div className="compose" style={{ maxWidth: 440 }}>
          <div className="compose-bar">{tr("Compte d'envoi externe")}<button onClick={() => { setExtPicker(null); setBusy(false); }} title={tr("Fermer")}><Icon name="close" size={18} /></button></div>
          <div style={{ padding: '6px 16px 16px' }}>
            <p className="setting-desc" style={{ marginTop: 0 }}>
              {tr("Ce message part vers <1>{count} destinataire(s) externe(s)</1> (ex. {sample}). Choisissez le compte à utiliser pour l'envoi :", { count: extPicker.count, sample: extPicker.sample }, [<b />])}
            </p>
            <div className="card">
              {extPicker.accounts.map((a) => (
                <button key={a.id} type="button" className="alias-row" style={{ width: '100%', textAlign: 'left', background: 'none', border: 'none', cursor: 'pointer' }}
                  onClick={() => { setExtPicker(null); send(a.id); }}>
                  <Icon name="mail" size={16} style={{ color: 'var(--accent)' }} />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontWeight: 600, fontSize: 13.5 }}>{a.label || a.email}</div>
                    <div className="setting-desc" style={{ margin: 0 }}>{a.email}{a.oauth ? ` · ${a.provider === 'gmail' ? 'Google' : 'Microsoft'}` : ''}</div>
                  </div>
                  <Icon name="send" size={15} />
                </button>
              ))}
            </div>
            <div className="modal-foot" style={{ marginTop: 12 }}>
              <button type="button" className="btn ghost" onClick={() => { setExtPicker(null); setBusy(false); }}>{tr("Annuler")}</button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (torrentConfig) {
    return (
      <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) { setTorrentConfig(null); onSent(); } }}>
        <div className="compose" style={{ maxWidth: 460 }}>
          <div className="compose-bar">{tr("Fichier volumineux envoyé · torrent")}<button onClick={() => { setTorrentConfig(null); onSent(); }} title={tr("Fermer")}><Icon name="close" size={18} /></button></div>
          <div style={{ padding: '6px 16px 16px' }}>
            <p className="setting-desc" style={{ marginTop: 0 }}>{tr("Vos fichiers (> 50 Mo) sont hébergés sur le serveur (<1>non chiffrés</1>) et partagés en <2>torrent web-seed</2> : le destinataire les récupère via <3>un client BitTorrent</3> (sans pair requis) ou en téléchargement direct. Le plafond concerne les téléchargements directs effectués en une seule fois. Il ne limite ni les téléchargements torrent ni les reprises partielles. La durée de conservation borne la disponibilité sur ce serveur.", null, [<b />, <b />, <b />])}</p>
            {torrentConfig.list.map((it) => <div key={it.infoHash} className="att-chip" style={{ marginBottom: 6 }}><Icon name="paperclip" size={13} /> {it.filename}</div>)}
            <div className="field" style={{ marginTop: 10 }}><label>{tr("Conservation")}</label>
              <select value={torrentConfig.retentionDays} onChange={(e) => setTorrentConfig({ ...torrentConfig, retentionDays: e.target.value })}>
                <option value="1">{tr("1 jour")}</option><option value="7">{tr("7 jours")}</option><option value="30">{tr("30 jours")}</option><option value="0">{tr("Tant que l'application tourne")}</option>
              </select>
            </div>
            <div className="field" style={{ marginTop: 8 }}><label>{tr("Téléchargements complets max, hors torrent/reprises")}</label>
              <input type="number" min="0" placeholder={tr("illimité")} value={torrentConfig.maxDownloads} onChange={(e) => setTorrentConfig({ ...torrentConfig, maxDownloads: e.target.value })} />
            </div>
            <div className="modal-foot" style={{ marginTop: 14 }}><button className="btn" onClick={finishTorrent}>{tr("Terminer")}</button></div>
          </div>
        </div>
      </div>
    );
  }

  // Adresses externes saisies (hors comet.mail) → message d'aiguillage sous le champ À.
  const typedExternal = [...splitAddr(to), ...splitAddr(cc)].map(normalizeEmail).filter(isExternalAddr);

  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="compose">
        <div className="compose-bar">
          {tr("Nouveau message{v1}", { v1: typedExternal.length ? ' · courrier externe' : tr(" · chiffré") })}
          <button onClick={onClose} title={tr("Fermer")}><Icon name="close" size={18} /></button>
        </div>

        {(aliases.length > 0 || relaisSortant.addresses.length > 0 || extAccounts.length > 0) && (
          <div className="row">
            <label>{tr("De")}</label>
            <select value={from} onChange={(e) => setFrom(e.target.value)} style={{ flex: 1 }} title={tr("Adresse d'envoi affichée au destinataire")}>
              <option value="">{tr("{email} · principale", { email: user.email })}</option>
              {aliases.map((a) => <option key={a.id} value={a.email}>{a.email}{a.label ? ` · ${a.label}` : ''}</option>)}
              {extAccounts.map((a) => <option key={`compte:${a.id}`} value={`compte:${a.id}`}>{a.email} · {nomFournisseur(a)}</option>)}
            </select>
          </div>
        )}

        <div className="row">
          <label>À</label>
          <input value={to} onChange={(e) => setTo(e.target.value)} placeholder="lea@crymios.mail, marc@crymios.mail" autoFocus
            onFocus={() => setSugOpen(true)} onBlur={() => setTimeout(() => setSugOpen(false), 150)} />
          {!showCc && <button className="btn ghost" style={{ padding: '4px 9px' }} onClick={() => setShowCc(true)}>Cc</button>}
        </div>
        {sugOpen && recent.filter((r) => !splitAddr(to).map(normalizeEmail).includes(normalizeEmail(r.email))).length > 0 && (
          <div className="sug-recent">
            <span className="sug-label">{tr("Récents")}</span>
            {recent.filter((r) => !splitAddr(to).map(normalizeEmail).includes(normalizeEmail(r.email))).map((r) => (
              <button type="button" key={r.email} className="sug-chip" title={r.email}
                onMouseDown={(e) => { e.preventDefault(); addRecipient(r.email); }}>
                <span className="sug-dot" style={{ background: r.avatarColor || 'var(--accent)' }} />{r.displayName || r.email}
              </button>
            ))}
          </div>
        )}
        {showCc && (
          <div className="row"><label>Cc</label><input value={cc} onChange={(e) => setCc(e.target.value)} placeholder="copie@crymios.mail" /></div>
        )}
        {typedExternal.length > 0 && (
          <div className="hint" style={{ margin: '2px 14px 4px', display: 'flex', alignItems: 'center', gap: 6 }}>
            <Icon name="mail" size={13} style={{ flexShrink: 0, color: extAccounts.length ? 'var(--accent)' : 'var(--danger)' }} />
            {fedEtat.active && <span>{tr("Sur un autre serveur Crymios, le message part chiffré de bout en bout ; sinon :")} </span>}
            {compteChoisi
              ? <span>{tr("Les destinataires hors Crymios recevront le message de <1>{email}</1> (non chiffré de bout en bout) ; ceux de Crymios, chiffré, de votre adresse Crymios.", { email: extAccounts.find((a) => a.id === compteChoisi)?.email }, [<b />])}</span>
              : relaisSortant.configured && (relaisSortant.addresses.includes(from) || extAccounts.length === 0)
              ? <span>{tr("Envoi depuis <1>{v1}</1>  {v2} (non chiffré de bout en bout).", { v1: relaisSortant.addresses.includes(from) ? from : relaisSortant.addresses[0], v2: relaisSortant.relais === 'smtp' ? tr("par le relais d’envoi de votre serveur") : tr("via le relais d'envoi") }, [<b />])}</span>
              : extAccounts.length === 0
              ? <span>{tr("Adresse externe détectée — connectez un compte mail (Gmail, Outlook…) dans <1>Paramètres</1> pour l'envoyer.", null, [<b />])}</span>
              : extAccounts.length === 1
                ? <span>{tr("Les destinataires hors Crymios partiront via <1>{email}</1> (non chiffré de bout en bout).", { email: extAccounts[0].email }, [<b />])}</span>
                : <span>{tr("Vous choisirez le compte d'envoi pour les destinataires hors Crymios.")}</span>}
          </div>
        )}
        <div className="row"><label>{tr("Objet")}</label><input value={subject} onChange={(e) => setSubject(e.target.value)} placeholder={tr("Objet du message")} /></div>
        <textarea value={body} onChange={(e) => setBody(e.target.value)} placeholder={tr("Écrivez votre message…")} />
        {choixFichiers && (
          <ChoisirFichierPartage externe={typedExternal.length > 0} fermer={() => setChoixFichiers(false)} inserer={(t) => {
            setBody((b) => `${b.replace(/\s+$/, '')}\n\n${t}\n`);
            setChoixFichiers(false);
            setMsg(tr("Lien ajouté au message. Les fichiers partagés s’afficheront sous le message chez le destinataire."));
          }} />
        )}

        {files.length > 0 && (
          <div className="att-row">
            {files.map((f) => (
              <span key={f.transferId} className="att-chip" title={f.large ? tr("Fichier volumineux (> 50 Mo) — hébergé sur le serveur, NON chiffré") : tr("Transfert pair-à-pair, chiffré")}>
                <Icon name="paperclip" size={13} /> {f.file.name} <span className="att-size">{fmtSize(f.file.size)}</span>
                {f.stripped && <span className="att-size" style={{ color: '#16a34a' }} title={tr("Métadonnées EXIF/géoloc retirées")}>{tr("· nettoyé")}</span>}
                {f.large && <span className="att-size" style={{ color: 'var(--danger)' }} title={tr("Fichier volumineux (> 50 Mo) — envoyé NON chiffré via le serveur (un client BitTorrent)")}>{tr("· non chiffré")}</span>}
                <button onClick={() => removeFile(f.transferId)} title={tr("Retirer")}><Icon name="close" size={12} /></button>
              </span>
            ))}
          </div>
        )}
        {files.some((f) => f.large) && (
          <div className="hint" style={{ margin: '2px 14px 6px', display: 'flex', alignItems: 'center', gap: 6 }}>
            <Icon name="paperclip" size={13} style={{ flexShrink: 0, color: 'var(--danger)' }} />
            <span>{tr("<1>Fichier de plus de 50 Mo</1> : envoyé <2>non chiffré</2> (hébergé sur le serveur, partagé via un client BitTorrent ou lien direct).", null, [<b />, <b />])}</span>
          </div>
        )}

        <div className="compose-foot">
          <button className="btn" disabled={busy} onClick={() => send()}><Icon name={schedule === 'off' ? 'send' : 'clock'} size={16} /> {schedule === 'off' ? tr("Envoyer") : tr("Programmer")}</button>
          <button className="btn ghost" disabled={busy} onClick={saveDraft}>{tr("Brouillon")}</button>
          <label className="icon-btn" title={tr("Joindre un fichier")} style={{ cursor: 'pointer' }}>
            <Icon name="paperclip" size={16} />
            <input type="file" multiple style={{ display: 'none' }} onChange={(e) => { addFiles([...e.target.files]); e.target.value = ''; }} />
          </label>
          <button type="button" className="icon-btn" title={tr("Partager depuis mes fichiers : un lien chiffré, à ouvrir avec ou sans compte")} disabled={busy} onClick={() => setChoixFichiers(true)}>
            <Icon name="link" size={16} />
          </button>
          {boxEnLigne && (
            <label className="icon-btn" title={tr("Partager un fichier depuis ma box maison : chiffré, il reste chez vous et se télécharge par un lien")} style={{ cursor: 'pointer' }}>
              <Icon name="shield" size={16} />
              <input type="file" style={{ display: 'none' }} disabled={busy} onChange={(e) => { partagerDepuisLaBox(e.target.files[0]); e.target.value = ''; }} />
            </label>
          )}
          <button type="button" className={`icon-btn ${showOpts ? 'active' : ''}`} title={tr("Plus d'options : modèle, message éphémère, envoi programmé")} aria-expanded={showOpts} onClick={() => setShowOpts((v) => !v)}>
            <Icon name="sliders" size={16} />
          </button>
          {showOpts && (<>
            {templates.length > 0 && (
              <label className="eph-select" title={tr("Insérer un modèle")}>
                <Icon name="draft" size={15} />
                <select value="" onChange={(e) => applyTemplate(e.target.value)}>
                  <option value="">{tr("Modèle…")}</option>
                  {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
              </label>
            )}
            <label className="eph-select" title={tr("Message éphémère")}>
              <Icon name="clock" size={15} />
              <select value={eph} onChange={(e) => setEph(e.target.value)}>
                <option value="off">{tr("Permanent")}</option>
                <option value="burn">{tr("Détruit après lecture")}</option>
                <option value="3600">{tr("Expire dans 1 h")}</option>
                <option value="86400">{tr("Expire dans 24 h")}</option>
                <option value="604800">{tr("Expire dans 7 jours")}</option>
              </select>
            </label>
            <label className="eph-select" title={tr("Envoi programmé")}>
              <Icon name="send" size={15} />
              <select value={schedule} onChange={(e) => setSchedule(e.target.value)}>
                <option value="off">{tr("Maintenant")}</option>
                <option value="1h">{tr("Dans 1 heure")}</option>
                <option value="tomorrow">{tr("Demain 8 h")}</option>
                <option value="custom">{tr("Date précise…")}</option>
              </select>
            </label>
            {schedule === 'custom' && <input type="datetime-local" className="sched-input" value={schedAt} onChange={(e) => setSchedAt(e.target.value)} />}
          </>)}
          <span className="msg">{msg}</span>
        </div>
      </div>
    </div>
  );
}
