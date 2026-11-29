// Box maison, étape 1 (docs/box-maison.md) : un petit appareil chez soi qui garde son
// courrier. Cette section l'appaire (jeton à usage limité, montré une fois), dit si elle
// est en ligne, et règle l'option qui fait oublier au serveur ce que la box a déjà.
import { useCallback, useEffect, useRef, useState } from 'react';
import qrcode from 'qrcode-generator';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { unwrapKey } from '../crypto.js';
import { codeVerification, deB64 } from '../noise.js';
import { certifierBox, certificatValide } from '../canalbox.js';
import { demarrerCanalBox, suivreCanalBox, requeteBox } from '../boxcanal-app.js';
import { listeDepots, renouvelerDepot } from '../depot-app.js';
import { encoderInvitation } from '../invitation.js';
import RecevoirChezUnProche from './RecevoirChezUnProche.jsx';
import Icon from './Icon.jsx';

const octets = (n) => (n == null ? '?' : n >= 1e9 ? `${(n / 1e9).toFixed(1)} Go` : n >= 1e6 ? `${Math.round(n / 1e6)} Mo` : `${Math.round(n / 1e3)} ko`);
const LIBELLE_CANAL = {
  local: 'direct, sur votre réseau local',
  relais: 'à travers le serveur, chiffré de bout en bout',
  connexion: 'connexion…',
  'hors-ligne': 'box hors ligne',
};

/**
 * Le code que la box affiche au démarrage, recalculé ici avec la clé que le serveur annonce
 * et l'identité de CE compte. Deux codes identiques = personne ne s'est glissé entre les deux.
 */
function Verification({ box, onCertifiee }) {
  const { user, signIdentity } = useAuth();
  const [code, setCode] = useState('');
  const [err, setErr] = useState('');
  useEffect(() => {
    if (box?.cleCanal && signIdentity) codeVerification(deB64(box.cleCanal), signIdentity.publicKey).then(setCode);
  }, [box?.cleCanal, signIdentity]);
  if (!box?.cleCanal) return <div className="setting-desc" style={{ margin: '10px 0 0' }}>La box n’a pas encore annoncé sa clé de canal chiffré : lancez-la (version à jour).</div>;
  if (!signIdentity) return <div className="setting-desc" style={{ margin: '10px 0 0' }}>Déverrouillez votre courrier pour vérifier la box.</div>;
  async function confirmer() {
    setErr('');
    try {
      const certificat = await certifierBox({ userId: user.id, cleCanal: box.cleCanal, identite: signIdentity });
      const r = await api.put('/box/certificat', { certificat });
      onCertifiee(r.box);
      demarrerCanalBox({ user, identite: signIdentity });
    } catch (e) { setErr(e.message || String(e)); }
  }
  return (
    <div className="encart-etat neutre" style={{ marginTop: 10 }}>
      <Icon name="shield" size={16} />
      <div style={{ minWidth: 0 }}>
        <b>Vérifiez votre box.</b> Au démarrage, elle affiche un code de vérification. Il doit être
        exactement celui-ci :
        <div style={{ fontFamily: 'ui-monospace, monospace', fontSize: 15, fontWeight: 700, letterSpacing: 1, margin: '8px 0' }}>{code || '…'}</div>
        S’il est différent, ne confirmez pas : quelqu’un s’est placé entre vous et votre box.
        <div style={{ marginTop: 8 }}><button className="btn" onClick={confirmer}><Icon name="check" size={15} /> C’est le même code</button></div>
        {err && <div style={{ color: 'var(--danger)', marginTop: 6 }}>{err}</div>}
      </div>
    </div>
  );
}

// Place réservée au courrier sur la box, en Go (0 = aucune limite).
const TAILLES_GO = [0, 1, 2, 5, 10, 20, 50, 100, 200, 500];
const GO = 1024 ** 3;

/**
 * La place que la box peut prendre pour le courrier. Pleine, elle arrête de relever (le serveur
 * garde les nouveaux messages, comme si elle était éteinte), ou, si on l'a voulu, efface les plus
 * vieux messages qu'elle est seule à garder.
 */
function PlaceReservee({ espace, busy, faire }) {
  const [limite, setLimite] = useState(espace?.limite ? Math.round(espace.limite / GO) : 0);
  const [purge, setPurge] = useState(!!espace?.purgeAuto);
  if (!espace) return null;
  const options = [...new Set([...TAILLES_GO, limite])].sort((a, b) => a - b);
  const inchange = (limite ? limite * GO : null) === (espace.limite || null) && (purge && !!limite) === !!espace.purgeAuto;
  const enregistrer = () => faire('stockage:limite', { octets: limite ? limite * GO : null, purgeAuto: !!limite && purge },
    limite && purge && !espace.purgeAuto
      ? 'Dès que la limite est atteinte, la box effacera DÉFINITIVEMENT ses plus vieux messages, parmi ceux qu’elle est seule à garder (jamais les archives, les brouillons ni les messages suivis). Continuer ?'
      : null,
    () => (limite ? `Place réservée : ${limite} Go.` : 'Plus de limite : la box utilise tout son support.'));
  return (
    <div style={{ margin: '2px 0 12px' }}>
      <div className="setting-desc" style={{ margin: '0 0 6px' }}>
        Courrier sur la box : <b>{octets(espace.courrier)}</b>{espace.limite ? <> sur {Math.round(espace.limite / GO)} Go réservés</> : null}
        {espace.libre != null && <> · {octets(espace.libre)} libres sur {espace.externe ? 'le support externe' : 'la box'}</>}.
        {espace.plein && <b style={{ color: 'var(--danger)' }}> Limite atteinte : les nouveaux messages restent sur le serveur.</b>}
      </div>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <label style={{ fontSize: 13 }}>Place réservée au courrier{' '}
          <select value={limite} onChange={(e) => setLimite(Number(e.target.value))} disabled={busy}>
            {options.map((o) => <option key={o} value={o}>{o ? `${o} Go` : 'Aucune limite'}</option>)}
          </select>
        </label>
        <label style={{ fontSize: 13, display: 'flex', gap: 6, alignItems: 'center' }}>
          <input type="checkbox" checked={purge && !!limite} disabled={busy || !limite} onChange={(e) => setPurge(e.target.checked)} />
          Supprimer les plus vieux messages quand elle est pleine
        </label>
        <button className="btn ghost" disabled={busy || inchange} onClick={enregistrer}>Enregistrer</button>
      </div>
      <div className="setting-desc" style={{ margin: '6px 0 0' }}>
        Sans suppression automatique, la box arrête de relever une fois pleine : le serveur garde les nouveaux messages jusqu’à ce que vous fassiez de la place.
        Ne sont jamais supprimés : les archives, les brouillons, les messages suivis (étoile), et ceux que le serveur garde encore.
      </div>
    </div>
  );
}

/** Stockage externe de la box (clé USB, disque) : par le canal chiffré seulement. */
function Stockage() {
  const { privateKey } = useAuth();
  const [etat, setEtat] = useState(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const charger = () => requeteBox('stockage:etat').then(setEtat).catch((e) => setMsg(e.message));
  useEffect(() => { charger(); }, []);
  async function faire(op, params, confirmation, apres) {
    if (confirmation && !window.confirm(confirmation)) return;
    setBusy(true); setMsg('');
    try { const r = await requeteBox(op, params); setMsg(apres ? apres(r) : 'Fait.'); if (!r.redemarrage) await charger(); }
    catch (e) { setMsg(e.message || String(e)); }
    finally { setBusy(false); }
  }
  async function restaurer(volume, nom) {
    if (!privateKey) { setMsg('Déverrouillez d’abord votre courrier : la sauvegarde ne s’ouvre qu’avec votre clé.'); return; }
    if (!window.confirm(`Restaurer « ${nom} » ? Le courrier de la box revient à l’état de cette sauvegarde (la base actuelle est gardée à côté). La box redémarre.`)) return;
    setBusy(true); setMsg('');
    try {
      const entete = await requeteBox('stockage:entete', { volume, nom });
      // La clé de la sauvegarde s'ouvre ICI, avec votre clé privée, puis part à la box par
      // le canal chiffré : le serveur ne la voit jamais.
      const cle = await unwrapKey(entete.cleEnveloppee, privateKey);
      await requeteBox('stockage:restaurer', { volume, nom, cle });
      setMsg('Sauvegarde restaurée : la box redémarre.');
    } catch (e) { setMsg(e.message || String(e)); } finally { setBusy(false); }
  }
  if (!etat) return <div className="setting-desc" style={{ marginTop: 8 }}>{msg || 'Lecture du stockage de la box…'}</div>;
  const sv = etat.sauvegarde || {};
  return (
    <div style={{ marginTop: 12 }}>
      <div className="setting-title" style={{ fontSize: 13.5 }}>Stockage de la box</div>
      <div className="setting-desc" style={{ margin: '2px 0 8px' }}>
        Données : {etat.donnees.externe ? <>sur un support externe (<code>{etat.donnees.dossier}</code>)</> : 'sur la box elle-même'}.
        {' '}Sauvegarde automatique : {sv.volume ? <>chaque jour sur <code>{sv.volume}</code>{sv.derniere ? `, dernière le ${new Date(sv.derniere).toLocaleString('fr-FR')}` : ''}</> : 'aucune'}.
        {sv.erreur && <span style={{ color: 'var(--danger)' }}> Dernière erreur : {sv.erreur}</span>}
      </div>
      <PlaceReservee key={`${etat.donnees.espace?.limite}-${etat.donnees.espace?.purgeAuto}`} espace={etat.donnees.espace} busy={busy} faire={faire} />
      {etat.volumes.length === 0 && <div className="setting-desc" style={{ margin: 0 }}>Aucun support externe détecté. Branchez une clé USB ou un disque sur la box.</div>}
      <div className="list">
        {etat.volumes.map((v) => (
          <div key={v.chemin} className="setting-row" style={{ padding: '6px 0', flexWrap: 'wrap', gap: 6 }}>
            <div style={{ flex: 1, minWidth: 160 }}><code>{v.chemin}</code> <span className="setting-desc" style={{ margin: 0 }}>· {octets(v.libre)} libres sur {octets(v.total)}</span></div>
            <button className="btn ghost" disabled={busy} onClick={() => faire('stockage:sauvegarder', { volume: v.chemin }, null, (r) => `Sauvegarde écrite (${octets(r.taille)}), puis chaque jour.`)}>Sauvegarder ici</button>
            {!etat.donnees.externe && (
              <button className="btn ghost" disabled={busy} onClick={() => faire('stockage:deplacer', { volume: v.chemin },
                'Toutes les données de la box seront copiées sur ce support, qui devra rester branché : sans lui, la box refusera de démarrer. La copie d’origine est gardée sur la box. Continuer ?',
                () => 'Données copiées : la box redémarre sur ce support.')}>Y mettre les données</button>
            )}
          </div>
        ))}
      </div>
      {sv.fichiers?.length > 0 && (
        <>
          <div className="setting-desc" style={{ margin: '10px 0 4px' }}>Sauvegardes sur <code>{sv.volume}</code> (chiffrées pour vous seul) :</div>
          {sv.fichiers.map((f) => (
            <div key={f.nom} className="setting-row" style={{ padding: '4px 0' }}>
              <div style={{ flex: 1, minWidth: 0, fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis' }}>{f.nom} · {octets(f.taille)}</div>
              <button className="btn ghost" disabled={busy} onClick={() => restaurer(sv.volume, f.nom)}>Restaurer</button>
            </div>
          ))}
        </>
      )}
      <div className="conservation-actions">
        {sv.volume && <button className="btn ghost" disabled={busy} onClick={() => faire('stockage:arreter-sauvegardes', {}, null, () => 'Sauvegardes automatiques arrêtées.')}>Arrêter les sauvegardes</button>}
        {etat.donnees.externe && <button className="btn ghost" disabled={busy} onClick={() => faire('stockage:rapatrier', {}, 'Recopier les données sur la box et ne plus utiliser le support ? La box redémarre.', () => 'Données rapatriées : la box redémarre.')}>Remettre les données sur la box</button>}
        <button className="btn ghost" disabled={busy} onClick={charger}>Actualiser</button>
      </div>
      {msg && <div className="conservation-message">{msg}</div>}
    </div>
  );
}

const quand = (s) => (s ? new Date(s.replace(' ', 'T') + 'Z').toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' }) : 'jamais');

/**
 * Les personnes qui peuvent déposer directement chez la box (étape 3). Rien ne s'affiche si
 * le dépôt n'est pas actif sur la box. « Renouveler » remplace les droits d'une personne
 * (droit fuité, téléphone perdu) : jusqu'à votre prochain message, son courrier passe par le
 * serveur, sans rien perdre.
 */
function DroitsDeDepot() {
  const { signIdentity } = useAuth();
  const [liste, setListe] = useState(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState('');
  const charger = () => listeDepots().then(setListe).catch(() => setListe(null));
  useEffect(() => { charger(); }, []);
  async function renouveler(adresse) {
    if (!signIdentity) { setMsg('Votre identité de signature n’est pas encore ouverte : réessayez dans un instant.'); return; }
    if (!window.confirm(`Renouveler le droit de dépôt de ${adresse} ? Son droit actuel cessera de fonctionner ; le nouveau lui parviendra avec votre prochain message. D’ici là, son courrier passe par le serveur.`)) return;
    setBusy(adresse); setMsg('');
    try { await renouvelerDepot({ pour: adresse, identite: signIdentity }); setMsg(`Droit de ${adresse} renouvelé.`); await charger(); }
    catch (e) { setMsg(e.message || String(e)); }
    finally { setBusy(''); }
  }
  if (!liste) return null;
  return (
    <div style={{ marginTop: 12 }}>
      <div className="setting-title" style={{ fontSize: 13.5 }}>Dépôt direct chez la box</div>
      <div className="setting-desc" style={{ margin: '2px 0 8px' }}>
        Ces personnes peuvent déposer leur courrier directement chez votre box : le serveur n’en garde pas de copie.
      </div>
      {liste.length === 0 && <div className="setting-desc" style={{ margin: 0 }}>Personne pour l’instant : le droit part avec le premier message que vous écrivez à quelqu’un.</div>}
      <div className="list">
        {liste.map((c) => (
          <div key={c.adresse} className="setting-row" style={{ padding: '6px 0', gap: 8 }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              {c.adresse}
              <span className="setting-desc" style={{ margin: 0 }}> · depuis le {quand(c.creeLe)}{c.renouveleLe ? `, renouvelé le ${quand(c.renouveleLe)}` : ''}</span>
            </div>
            <button className="btn ghost" disabled={!!busy} onClick={() => renouveler(c.adresse)}>{busy === c.adresse ? '…' : 'Renouveler'}</button>
          </div>
        ))}
      </div>
      {msg && <div className="setting-desc" style={{ marginTop: 6 }}>{msg}</div>}
    </div>
  );
}

/**
 * Étape 4 : à qui le relais de la box est ouvert, et les invitations (server/box/invites.js).
 * Rien ne s'affiche si le dépôt n'est pas actif sur la box. Une invitation permet à un proche
 * (souvent quelqu'un qui n'a qu'un téléphone) de recevoir son courrier chez VOTRE box.
 */
function MesInvites() {
  const [etat, setEtat] = useState(null);
  const [nom, setNom] = useState('');
  const [jours, setJours] = useState('30');
  const [nouvelle, setNouvelle] = useState(null); // { nom, texte } : montrée une seule fois
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const qrRef = useRef(null);
  const charger = () => requeteBox('relais:etat').then(setEtat).catch(() => setEtat(null));
  useEffect(() => { charger(); }, []);
  useEffect(() => {
    if (!nouvelle || !qrRef.current) return;
    try {
      const qr = qrcode(0, 'M'); qr.addData(nouvelle.texte); qr.make();
      qrRef.current.innerHTML = qr.createSvgTag({ cellSize: 3, margin: 2 });
      const sv = qrRef.current.querySelector('svg');
      if (sv) { sv.style.width = '200px'; sv.style.height = '200px'; sv.style.display = 'block'; }
    } catch { /* le texte reste copiable */ }
  }, [nouvelle]);

  async function faire(fn) {
    setBusy(true); setMsg('');
    try { await fn(); } catch (e) { setMsg(e.message || String(e)); } finally { setBusy(false); }
  }
  const ouvrir = (ouvertA) => faire(async () => {
    if (ouvertA === 'invites' && !window.confirm('Ouvrir votre box à vos invités ? Ceux à qui vous remettez un code pourront y recevoir leur courrier, chiffré pour eux : votre box le garde sans pouvoir le lire, dans les limites de chaque invitation.')) return;
    await requeteBox('relais:ouvrir', { ouvertA });
    await charger();
  });
  const inviter = () => faire(async () => {
    // 200 Mo en unités décimales, comme le reste de l'affichage (200 Mio s'affichait « 210 Mo »).
    const r = await requeteBox('invitation:creer', { nom: nom.trim(), joursValidite: Number(jours) || 0, quota: 200 * 1000 * 1000 });
    setNouvelle({ nom: r.nom, texte: encoderInvitation(r.invitation) });
    setNom('');
    await charger();
  });
  const retirer = (inv) => faire(async () => {
    const sauvegarde = inv.sauvegarde != null
      ? ` Sa sauvegarde chez vous (${octets(inv.sauvegarde)}) sera effacée aussi : s’il perd son appareil, il perdra ces messages.`
      : '';
    if (!window.confirm(`Retirer l’invitation de ${inv.nom} ? Son code cessera de fonctionner, ses boîtes chez vous seront fermées et le courrier qui y attend encore sera effacé.${sauvegarde}`)) return;
    await requeteBox('invitation:retirer', { reference: inv.reference });
    setMsg(`Invitation de ${inv.nom} retirée.`);
    await charger();
  });

  if (!etat) return null;
  const ouverte = etat.ouvertA === 'invites';
  return (
    <div style={{ marginTop: 12 }}>
      <div className="setting-title" style={{ fontSize: 13.5 }}>Ouvrir la box à des proches</div>
      <div className="setting-desc" style={{ margin: '2px 0 8px' }}>
        Un proche qui n’a pas de box peut recevoir son courrier chez la vôtre. Il lui arrive chiffré pour lui :
        votre box le garde sans pouvoir le lire, ainsi qu’une sauvegarde de ses messages, chiffrée elle aussi, qui
        occupe l’espace que vous lui prêtez. Elle voit en revanche combien de correspondants il a, quand ils lui
        écrivent et ce que pèse sa sauvegarde.
      </div>
      <div role="radiogroup" aria-label="Box ouverte à" style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 13.5 }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <input type="radio" name="box-ouverte-a" checked={!ouverte} disabled={busy} onChange={() => ouvrir('moi')} /> Moi seul
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <input type="radio" name="box-ouverte-a" checked={ouverte} disabled={busy} onChange={() => ouvrir('invites')} /> Mes invités
        </label>
      </div>
      {!ouverte && etat.invitations.length > 0 && (
        <div className="setting-desc" style={{ margin: '6px 0 0' }}>
          Fermée : vos invités ne reçoivent plus rien de nouveau chez vous, mais peuvent encore relever ce qui attend.
        </div>
      )}

      {etat.invitations.length > 0 && (
        <div className="list" style={{ marginTop: 8 }}>
          {etat.invitations.map((i) => (
            <div key={i.reference} className="setting-row" style={{ padding: '6px 0', gap: 8 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                {i.nom}
                <span className="setting-desc" style={{ margin: 0 }}>
                  {' '}· {octets(i.utilise)} sur {octets(i.quota)}{i.sauvegarde != null ? ` (dont sauvegarde ${octets(i.sauvegarde)})` : ''} · {i.boites} boîte{i.boites > 1 ? 's' : ''} sur {i.boitesMax}
                  {i.expire ? ` · code valable jusqu’au ${new Date(i.expire).toLocaleDateString('fr-FR')}` : ''}
                </span>
              </div>
              <button className="btn ghost" disabled={busy} onClick={() => retirer(i)}>Retirer</button>
            </div>
          ))}
        </div>
      )}

      {ouverte && (
        <div className="setting-row" style={{ padding: '8px 0 0', gap: 8, flexWrap: 'wrap' }}>
          <input className="input" style={{ flex: '1 1 160px', minWidth: 0, width: 'auto' }} placeholder="Pour qui ? (ex. : Maman)" maxLength={80}
            value={nom} onChange={(e) => setNom(e.target.value)} aria-label="Nom de la personne invitée" />
          <select className="input" style={{ flex: '0 0 auto', width: 'auto' }} value={jours} onChange={(e) => setJours(e.target.value)} aria-label="Validité du code">
            <option value="7">code valable 7 jours</option>
            <option value="30">code valable 30 jours</option>
            <option value="0">code sans échéance</option>
          </select>
          <button className="btn" disabled={busy || !nom.trim()} onClick={inviter}><Icon name="plus" size={15} /> Inviter</button>
        </div>
      )}

      {nouvelle && (
        <div className="encart-etat neutre" style={{ marginTop: 10 }}>
          <Icon name="info" size={16} />
          <div style={{ minWidth: 0 }}>
            <b>Invitation de {nouvelle.nom} — affichée une seule fois.</b> Faites scanner ce code, ou envoyez le texte
            dans un message chiffré. Ne le publiez pas : qui l’a peut recevoir du courrier chez vous, dans les limites de
            l’invitation. L’échéance ne vaut que pour ouvrir de nouvelles boîtes.
            <div ref={qrRef} style={{ margin: '8px 0', background: '#fff', width: 'fit-content', padding: 4 }} />
            <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', margin: 0, fontSize: 11.5 }}>{nouvelle.texte}</pre>
            <div className="setting-desc" style={{ margin: '6px 0 0' }}>
              Votre proche la colle dans Crymios, sur le web ou l’application de bureau : Paramètres → Confidentialité →
              Box maison → « Recevoir chez un proche ». Sur Android, il scanne ce code : Réglages → Box maison →
              « Lire le QR code de l’invitation ».
            </div>
            <div className="conservation-actions">
              <button className="btn ghost" onClick={() => navigator.clipboard?.writeText(nouvelle.texte).then(() => setMsg('Invitation copiée.'), () => setMsg('Copie impossible : sélectionnez le texte.'))}>Copier</button>
              <button className="btn ghost" onClick={() => setNouvelle(null)}>Masquer</button>
            </div>
          </div>
        </div>
      )}
      {msg && <div className="setting-desc" style={{ marginTop: 6 }}>{msg}</div>}
    </div>
  );
}

/** Section des Paramètres → Confidentialité. */
export default function BoxMaison() {
  const [box, setBox] = useState(undefined); // undefined = en chargement, null = aucune
  const [jeton, setJeton] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const { user, signIdentity } = useAuth();
  const [canal, setCanal] = useState({ mode: 'aucun' });
  const [verifiee, setVerifiee] = useState(false);
  useEffect(() => suivreCanalBox(setCanal), []);
  useEffect(() => {
    if (!box || !signIdentity || !user) { setVerifiee(false); return; }
    certificatValide({ userId: user.id, cleCanal: box.cleCanal, certificat: box.certificat, identitePublique: signIdentity.publicKey }).then(setVerifiee);
  }, [box?.cleCanal, box?.certificat, signIdentity, user?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const recharger = useCallback(() => api.get('/box').then((r) => setBox(r.box)).catch(() => setBox(null)), []);
  useEffect(() => { recharger(); }, [recharger]);
  // L'état « en ligne » change sans nous : on le relit tant que la section est ouverte.
  useEffect(() => { const t = setInterval(recharger, 10_000); return () => clearInterval(t); }, [recharger]);

  async function agir(fn) {
    setErr(''); setBusy(true);
    try { await fn(); } catch (e) { setErr(e.message || String(e)); } finally { setBusy(false); }
  }

  const creer = () => agir(async () => {
    if (box && !window.confirm('Créer un nouveau jeton remplace la box actuelle : elle sera déconnectée et devra être relancée avec le nouveau jeton. Continuer ?')) return;
    const r = await api.post('/box', { nom: 'Box maison' });
    setJeton(r.jeton); setBox(r.box);
  });

  const retirer = () => agir(async () => {
    const msg = box?.oubli
      ? 'Le serveur a effacé sa copie du courrier que la box détient : en retirant la box, ce courrier ne sera plus visible sur vos autres appareils. Il reste sur la box elle-même. Retirer quand même ?'
      : 'Retirer la box ? Votre courrier reste sur le serveur, rien n’est perdu.';
    if (!window.confirm(msg)) return;
    await api.del('/box');
    setJeton(''); setBox(null);
  });

  const reglerOubli = (actif) => agir(async () => {
    if (actif && !window.confirm('Le serveur effacera sa copie de chaque message dès que la box l’aura enregistré. Il n’existe pas encore de sauvegarde de la box : si elle tombe en panne ou disparaît, ce courrier est perdu. Activer ?')) return;
    const r = await api.post('/box/oubli', { actif });
    setBox(r.box);
  });

  if (box === undefined) return null;
  const central = window.location.origin;

  return (
    <div className="ss-section ss-confidentialite conservation" style={{ marginTop: 20 }}>
      <div className="conservation-tete">
        <div className="conservation-pictogramme"><Icon name="archive" size={19} /></div>
        <div>
          <div className="conservation-titre">Box maison</div>
          <div className="conservation-raison">
            Un petit appareil chez vous (Raspberry Pi, vieux PC) qui reçoit et garde votre courrier. Vos
            appareils le lisent à travers le serveur, qui ne fait que transmettre. Il n’y a rien à ouvrir
            sur votre box Internet : c’est la box maison qui se connecte au serveur.
          </div>
        </div>
      </div>

      {!box && (
        <div className="conservation-actions">
          <button className="btn" disabled={busy} onClick={creer}><Icon name="plus" size={15} /> Installer une box</button>
        </div>
      )}
      {!box && <RecevoirChezUnProche />}

      {box && (
        <div className={`encart-etat ${box.connectee ? 'accent' : 'alerte'}`} role="status">
          <Icon name={box.connectee ? 'check' : 'alert'} size={16} />
          <div>
            <b>{box.nom}</b> — {box.connectee ? 'connectée' : 'hors ligne'} (vue le {quand(box.vueLe)}).
            <br />
            {box.oubli
              ? (box.gardeParLeServeur === 0
                ? <>Le serveur ne garde plus de copie de votre courrier (hors brouillons et envois programmés).</>
                : <>Le serveur garde encore <b>{box.gardeParLeServeur}</b> message(s), le temps que la box les enregistre.</>)
              : <>Le serveur garde aussi une copie de tout votre courrier.</>}
            {!box.connectee && <><br />Tant qu’elle est hors ligne, vos appareils ne voient que ce que le serveur garde encore.</>}
            {verifiee && <><br /><b>Canal chiffré :</b> {LIBELLE_CANAL[canal.mode] || 'en attente'}.</>}
          </div>
        </div>
      )}
      {box && !verifiee && <Verification box={box} onCertifiee={(b) => setBox(b)} />}
      {box && verifiee && (canal.mode === 'local' || canal.mode === 'relais') && <Stockage />}
      {box && verifiee && (canal.mode === 'local' || canal.mode === 'relais') && <DroitsDeDepot />}
      {box && verifiee && (canal.mode === 'local' || canal.mode === 'relais') && <MesInvites />}

      {jeton && (
        <div className="encart-etat neutre" style={{ marginTop: 10 }}>
          <Icon name="info" size={16} />
          <div style={{ minWidth: 0 }}>
            <b>Jeton de la box — affiché une seule fois.</b> Il permet seulement à la box de relever votre
            courrier chiffré : ni d’envoyer, ni d’ouvrir votre compte. Sur la box (Raspberry Pi ou tout
            Linux), collez cette commande dans un terminal :
            <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', margin: '8px 0 0', fontSize: 12 }}>
{`curl -fsSL ${central}/api/box/installer.sh | sudo bash -s -- ${jeton}`}
            </pre>
            <div className="setting-desc" style={{ margin: '8px 0 0' }}>
              Elle installe tout, démarre la box (et la relance après une coupure de courant), puis affiche
              son code de vérification. Le code se lit aussi sur la page de la box, depuis n’importe quel
              appareil de la maison : <code>http://&lt;nom-de-la-box&gt;.local:4799/</code>. Relancer la commande
              met la box à jour. Sur un PC Windows, l’installation en un geste n’existe pas encore.
            </div>
          </div>
        </div>
      )}

      {box && (
        <>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '12px 0 4px', fontSize: 13.5 }}>
            <input type="checkbox" checked={box.oubli} disabled={busy} onChange={(e) => reglerOubli(e.target.checked)} />
            Le serveur efface sa copie dès que la box a le message
          </label>
          <div className="setting-desc" style={{ margin: 0 }}>
            Désactivé par défaut : la sauvegarde de la box n’existe pas encore, et perdre la box, c’est alors
            perdre ce courrier. Les brouillons, les envois programmés et les pièces jointes reçues de
            l’extérieur restent sur le serveur, qui en a besoin.
          </div>
          <div className="conservation-actions">
            <button className="btn ghost" disabled={busy} onClick={creer}>Nouveau jeton</button>
            <button className="btn ghost" disabled={busy} onClick={retirer}>Retirer la box</button>
          </div>
        </>
      )}
      {err && <div className="conservation-message" style={{ color: 'var(--danger)' }}>{err}</div>}

      <div className="conservation-note">
        <Icon name="lock" size={13} />
        <span>
          La box ne lit pas votre courrier : il lui arrive chiffré pour vous, et elle n’a pas votre clé. Une
          fois la box vérifiée, ce que vos appareils lui demandent passe par un canal chiffré de bout en bout :
          le serveur ne voit plus ce qui circule, seulement qu’un appareil parle à sa box. À la maison,
          l’application de bureau joint la box directement, sans passer par Internet.
        </span>
      </div>
    </div>
  );
}
