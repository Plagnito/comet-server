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
import AdministrationBox, { QuotasInvites, PlafondInvitation } from './box/AdministrationBox.jsx';
import Icon from './Icon.jsx';
import { fichiersDeMaBox, retirerFichier } from '../fichiers-box.js';
import { passkeysPossibles, preuvePasskey, messagePasskey } from '../passkey.js';
import { tr, locale, unite } from '../i18n.js';

const octets = (n) => (n == null ? '?' : n >= 1e9 ? `${(n / 1e9).toFixed(1)} ${unite('Go')}` : n >= 1e6 ? `${Math.round(n / 1e6)} ${unite('Mo')}` : `${Math.round(n / 1e3)} ${unite('ko')}`);
const LIBELLE_CANAL = {
  local: tr("direct, sur votre réseau local"),
  relais: tr("à travers le serveur, chiffré de bout en bout"),
  connexion: tr("connexion…"),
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
  if (!box?.cleCanal) return <div className="setting-desc" style={{ margin: '10px 0 0' }}>{tr("La box n’a pas encore annoncé sa clé de canal chiffré : lancez-la (version à jour).")}</div>;
  if (!signIdentity) return <div className="setting-desc" style={{ margin: '10px 0 0' }}>{tr("Déverrouillez votre courrier pour vérifier la box.")}</div>;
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
        {tr("<1>Vérifiez votre box.</1> Au démarrage, elle affiche un code de vérification. Il doit être exactement celui-ci :{el1}S’il est différent, ne confirmez pas : quelqu’un s’est placé entre vous et votre box.", { el1: <div style={{ fontFamily: 'ui-monospace, monospace', fontSize: 15, fontWeight: 700, letterSpacing: 1, margin: '8px 0' }}>{code || '…'}</div> }, [<b />])}
        <div style={{ marginTop: 8 }}><button className="btn" onClick={confirmer}><Icon name="check" size={15} /> {tr("C’est le même code")}</button></div>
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
      ? tr("Dès que la limite est atteinte, la box effacera DÉFINITIVEMENT ses plus vieux messages, parmi ceux qu’elle est seule à garder (jamais les archives, les brouillons ni les messages suivis). Continuer ?")
      : null,
    () => (limite ? tr("Place réservée : {limite} Go.", { limite }) : tr("Plus de limite : la box utilise tout son support.")));
  return (
    <div style={{ margin: '2px 0 12px' }}>
      <div className="setting-desc" style={{ margin: '0 0 6px' }}>
        {tr("Courrier sur la box : <1>{v1}</1>", { v1: octets(espace.courrier) }, [<b />])}{espace.limite ? <> {tr("sur {v1} Go réservés", { v1: Math.round(espace.limite / GO) })}</> : null}
        {espace.libre != null && <> {tr("· {v1} libres sur {v2}", { v1: octets(espace.libre), v2: espace.externe ? tr("le support externe") : tr("la box") })}</>}.
        {espace.plein && <b style={{ color: 'var(--danger)' }}> {tr("Limite atteinte : les nouveaux messages restent sur le serveur.")}</b>}
      </div>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <label style={{ fontSize: 13 }}>{tr("Place réservée au courrier{v1}{el2}", { v1: ' ', el2: <select value={limite} onChange={(e) => setLimite(Number(e.target.value))} disabled={busy}>
            {options.map((o) => <option key={o} value={o}>{o ? `${o} ${unite('Go')}` : tr("Aucune limite")}</option>)}
          </select> })}
        </label>
        <label style={{ fontSize: 13, display: 'flex', gap: 6, alignItems: 'center' }}>
          <input type="checkbox" checked={purge && !!limite} disabled={busy || !limite} onChange={(e) => setPurge(e.target.checked)} />
          {tr("Supprimer les plus vieux messages quand elle est pleine")}
        </label>
        <button className="btn ghost" disabled={busy || inchange} onClick={enregistrer}>{tr("Enregistrer")}</button>
      </div>
      <div className="setting-desc" style={{ margin: '6px 0 0' }}>
        {tr("Sans suppression automatique, la box arrête de relever une fois pleine : le serveur garde les nouveaux messages jusqu’à ce que vous fassiez de la place. Ne sont jamais supprimés : les archives, les brouillons, les messages suivis (étoile), et ceux que le serveur garde encore.")}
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
    try { const r = await requeteBox(op, params); setMsg(apres ? apres(r) : tr("Fait.")); if (!r.redemarrage) await charger(); }
    catch (e) { setMsg(e.message || String(e)); }
    finally { setBusy(false); }
  }
  async function restaurer(volume, nom) {
    if (!privateKey) { setMsg(tr("Déverrouillez d’abord votre courrier : la sauvegarde ne s’ouvre qu’avec votre clé.")); return; }
    if (!window.confirm(tr("Restaurer « {nom} » ? Le courrier de la box revient à l’état de cette sauvegarde (la base actuelle est gardée à côté). La box redémarre.", { nom }))) return;
    setBusy(true); setMsg('');
    try {
      const entete = await requeteBox('stockage:entete', { volume, nom });
      // La clé de la sauvegarde s'ouvre ICI, avec votre clé privée, puis part à la box par
      // le canal chiffré : le serveur ne la voit jamais.
      const cle = await unwrapKey(entete.cleEnveloppee, privateKey);
      await requeteBox('stockage:restaurer', { volume, nom, cle });
      setMsg(tr("Sauvegarde restaurée : la box redémarre."));
    } catch (e) { setMsg(e.message || String(e)); } finally { setBusy(false); }
  }
  if (!etat) return <div className="setting-desc" style={{ marginTop: 8 }}>{msg || tr("Lecture du stockage de la box…")}</div>;
  const sv = etat.sauvegarde || {};
  return (
    <div style={{ marginTop: 12 }}>
      <div className="setting-title" style={{ fontSize: 13.5 }}>{tr("Stockage de la box")}</div>
      <div className="setting-desc" style={{ margin: '2px 0 8px' }}>
        {tr("Données :")} {etat.donnees.externe ? <>{tr("sur un support externe (<1>{dossier}</1>)", { dossier: etat.donnees.dossier }, [<code />])}</> : tr("sur la box elle-même")}{tr(".{v1}Sauvegarde automatique :", { v1: ' ' })} {sv.volume ? <>{tr("chaque jour sur <1>{volume}</1>{v2}", { volume: sv.volume, v2: sv.derniere ? tr(", dernière le {v1}", { v1: new Date(sv.derniere).toLocaleString(locale()) }) : '' }, [<code />])}</> : 'aucune'}.
        {sv.erreur && <span style={{ color: 'var(--danger)' }}> {tr("Dernière erreur : {erreur}", { erreur: sv.erreur })}</span>}
      </div>
      <PlaceReservee key={`${etat.donnees.espace?.limite}-${etat.donnees.espace?.purgeAuto}`} espace={etat.donnees.espace} busy={busy} faire={faire} />
      {etat.volumes.length === 0 && <div className="setting-desc" style={{ margin: 0 }}>{tr("Aucun support externe détecté. Branchez une clé USB ou un disque sur la box.")}</div>}
      <div className="list">
        {etat.volumes.map((v) => (
          <div key={v.chemin} className="setting-row" style={{ padding: '6px 0', flexWrap: 'wrap', gap: 6 }}>
            <div style={{ flex: 1, minWidth: 160 }}>{tr("<1>{chemin}</1>  <2>· {v2} libres sur {v3}</2>", { chemin: v.chemin, v2: octets(v.libre), v3: octets(v.total) }, [<code />, <span className="setting-desc" style={{ margin: 0 }} />])}</div>
            <button className="btn ghost" disabled={busy} onClick={() => faire('stockage:sauvegarder', { volume: v.chemin }, null, (r) => tr("Sauvegarde écrite ({v1}), puis chaque jour.", { v1: octets(r.taille) }))}>{tr("Sauvegarder ici")}</button>
            {!etat.donnees.externe && (
              <button className="btn ghost" disabled={busy} onClick={() => faire('stockage:deplacer', { volume: v.chemin },
                tr("Toutes les données de la box seront copiées sur ce support, qui devra rester branché : sans lui, la box refusera de démarrer. La copie d’origine est gardée sur la box. Continuer ?"),
                () => tr("Données copiées : la box redémarre sur ce support."))}>{tr("Y mettre les données")}</button>
            )}
          </div>
        ))}
      </div>
      {sv.fichiers?.length > 0 && (
        <>
          <div className="setting-desc" style={{ margin: '10px 0 4px' }}>{tr("Sauvegardes sur <1>{volume}</1> (chiffrées pour vous seul) :", { volume: sv.volume }, [<code />])}</div>
          {sv.fichiers.map((f) => (
            <div key={f.nom} className="setting-row" style={{ padding: '4px 0' }}>
              <div style={{ flex: 1, minWidth: 0, fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis' }}>{f.nom} · {octets(f.taille)}</div>
              <button className="btn ghost" disabled={busy} onClick={() => restaurer(sv.volume, f.nom)}>{tr("Restaurer")}</button>
            </div>
          ))}
        </>
      )}
      <div className="conservation-actions">
        {sv.volume && <button className="btn ghost" disabled={busy} onClick={() => faire('stockage:arreter-sauvegardes', {}, null, () => tr("Sauvegardes automatiques arrêtées."))}>{tr("Arrêter les sauvegardes")}</button>}
        {etat.donnees.externe && <button className="btn ghost" disabled={busy} onClick={() => faire('stockage:rapatrier', {}, tr("Recopier les données sur la box et ne plus utiliser le support ? La box redémarre."), () => tr("Données rapatriées : la box redémarre."))}>{tr("Remettre les données sur la box")}</button>}
        <button className="btn ghost" disabled={busy} onClick={charger}>{tr("Actualiser")}</button>
      </div>
      {msg && <div className="conservation-message">{msg}</div>}
    </div>
  );
}

const quand = (s) => (s ? new Date(s.replace(' ', 'T') + 'Z').toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' }) : 'jamais');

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
    if (!signIdentity) { setMsg(tr("Votre identité de signature n’est pas encore ouverte : réessayez dans un instant.")); return; }
    if (!window.confirm(tr("Renouveler le droit de dépôt de {adresse} ? Son droit actuel cessera de fonctionner ; le nouveau lui parviendra avec votre prochain message. D’ici là, son courrier passe par le serveur.", { adresse }))) return;
    setBusy(adresse); setMsg('');
    try { await renouvelerDepot({ pour: adresse, identite: signIdentity }); setMsg(tr("Droit de {adresse} renouvelé.", { adresse })); await charger(); }
    catch (e) { setMsg(e.message || String(e)); }
    finally { setBusy(''); }
  }
  if (!liste) return null;
  return (
    <div style={{ marginTop: 12 }}>
      <div className="setting-title" style={{ fontSize: 13.5 }}>{tr("Dépôt direct chez la box")}</div>
      <div className="setting-desc" style={{ margin: '2px 0 8px' }}>
        {tr("Ces personnes peuvent déposer leur courrier directement chez votre box : le serveur n’en garde pas de copie.")}
      </div>
      {liste.length === 0 && <div className="setting-desc" style={{ margin: 0 }}>{tr("Personne pour l’instant : le droit part avec le premier message que vous écrivez à quelqu’un.")}</div>}
      <div className="list">
        {liste.map((c) => (
          <div key={c.adresse} className="setting-row" style={{ padding: '6px 0', gap: 8 }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              {tr("{adresse}<1> · depuis le {v2}{v3}</1>", { adresse: c.adresse, v2: quand(c.creeLe), v3: c.renouveleLe ? tr(", renouvelé le {v1}", { v1: quand(c.renouveleLe) }) : '' }, [<span className="setting-desc" style={{ margin: 0 }} />])}
            </div>
            <button className="btn ghost" disabled={!!busy} onClick={() => renouveler(c.adresse)}>{busy === c.adresse ? '…' : tr("Renouveler")}</button>
          </div>
        ))}
      </div>
      {msg && <div className="setting-desc" style={{ marginTop: 6 }}>{msg}</div>}
    </div>
  );
}

/**
 * Les fichiers que la box sert en ce moment (server/box/fichiers.js). Leurs noms sont chiffrés
 * avec eux : ni la box ni le serveur ne les connaissent, on ne montre donc que taille, échéance
 * et nombre de téléchargements. Un fichier se partage depuis la fenêtre de rédaction.
 */
function FichiersPartages() {
  const [liste, setListe] = useState(null);
  const [msg, setMsg] = useState('');
  const charger = () => fichiersDeMaBox().then((r) => setListe(r.fichiers || [])).catch(() => setListe(null));
  useEffect(() => { charger(); }, []);
  async function retirer(id) {
    if (!window.confirm(tr("Retirer ce fichier de votre box ? Son lien cessera de fonctionner pour tout le monde."))) return;
    try { await retirerFichier(id); await charger(); } catch (e) { setMsg(e.message); }
  }
  if (!liste) return null;
  const mo = (o) => `${(o / 1048576).toFixed(1)} ${unite('Mo')}`;
  return (
    <div style={{ marginTop: 12 }}>
      <div className="setting-title" style={{ fontSize: 13.5 }}>{tr("Fichiers partagés depuis la box")}</div>
      <div className="setting-desc" style={{ margin: '2px 0 8px' }}>
        {tr("Partagez un fichier depuis la fenêtre de rédaction (bouton bouclier) : il est chiffré sur cet appareil, reste chez vous, et se télécharge par un lien qui porte sa clé. Le serveur ne fait que le transmettre.")}
      </div>
      {liste.length === 0 && <div className="setting-desc" style={{ margin: 0 }}>{tr("Aucun fichier partagé pour l’instant.")}</div>}
      <div className="list">
        {liste.map((f) => (
          <div key={f.id} className="setting-row" style={{ padding: '6px 0', gap: 8 }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              {tr("{v1}<1> · partagé le {v2}, jusqu’au {v3} · téléchargé {telechargements} fois</1>", { v1: mo(f.taille), v2: quand(f.creeLe), v3: quand(f.expireLe), telechargements: f.telechargements }, [<span className="setting-desc" style={{ margin: 0 }} />])}
            </div>
            <button className="btn ghost" onClick={() => retirer(f.id)}>{tr("Retirer")}</button>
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
    if (ouvertA === 'invites' && !window.confirm(tr("Ouvrir votre box à vos invités ? Ceux à qui vous remettez un code pourront y recevoir leur courrier, chiffré pour eux : votre box le garde sans pouvoir le lire, dans les limites de chaque invitation."))) return;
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
      ? tr(" Sa sauvegarde chez vous ({v1}) sera effacée aussi : s’il perd son appareil, il perdra ces messages.", { v1: octets(inv.sauvegarde) })
      : '';
    if (!window.confirm(tr("Retirer l’invitation de {nom} ? Son code cessera de fonctionner, ses boîtes chez vous seront fermées et le courrier qui y attend encore sera effacé.{sauvegarde}", { nom: inv.nom, sauvegarde }))) return;
    await requeteBox('invitation:retirer', { reference: inv.reference });
    setMsg(tr("Invitation de {nom} retirée.", { nom: inv.nom }));
    await charger();
  });

  if (!etat) return null;
  const ouverte = etat.ouvertA === 'invites';
  return (
    <div style={{ marginTop: 12 }}>
      <div className="setting-title" style={{ fontSize: 13.5 }}>{tr("Ouvrir la box à des proches")}</div>
      <div className="setting-desc" style={{ margin: '2px 0 8px' }}>
        {tr("Un proche qui n’a pas de box peut recevoir son courrier chez la vôtre. Il lui arrive chiffré pour lui : votre box le garde sans pouvoir le lire, ainsi qu’une sauvegarde de ses messages, chiffrée elle aussi, qui occupe l’espace que vous lui prêtez. Elle voit en revanche combien de correspondants il a, quand ils lui écrivent et ce que pèse sa sauvegarde.")}
      </div>
      <div role="radiogroup" aria-label={tr("Box ouverte à")} style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 13.5 }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <input type="radio" name="box-ouverte-a" checked={!ouverte} disabled={busy} onChange={() => ouvrir('moi')} /> {tr("Moi seul")}
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <input type="radio" name="box-ouverte-a" checked={ouverte} disabled={busy} onChange={() => ouvrir('invites')} /> {tr("Mes invités")}
        </label>
      </div>
      {!ouverte && etat.invitations.length > 0 && (
        <div className="setting-desc" style={{ margin: '6px 0 0' }}>
          {tr("Fermée : vos invités ne reçoivent plus rien de nouveau chez vous, mais peuvent encore relever ce qui attend.")}
        </div>
      )}

      {etat.invitations.length > 0 && <QuotasInvites quotas={etat.quotas} nbInvitations={etat.invitations.length} recharger={charger} />}

      {etat.invitations.length > 0 && (
        <div className="list" style={{ marginTop: 8 }}>
          {etat.invitations.map((i) => (
            <div key={i.reference} className="setting-row" style={{ padding: '6px 0', gap: 8 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                {tr("{nom}<1>{v2}· {v3}{v4}{v5} · {boites} {v7} sur {boitesMax}{v9}</1>", { nom: i.nom, v2: ' ', v3: octets(i.utilise), v4: etat.quotas?.mode === 'collectif' ? '' : tr(" sur {v1}", { v1: octets(i.quota) }), v5: i.sauvegarde != null ? ` (dont sauvegarde ${octets(i.sauvegarde)})` : '', boites: i.boites, v7: i.boites > 1 ? tr("boîtes") : tr("boîte"), boitesMax: i.boitesMax, v9: i.expire ? tr(" · code valable jusqu’au {v1}", { v1: new Date(i.expire).toLocaleDateString(locale()) }) : '' }, [<span className="setting-desc" style={{ margin: 0 }} />])}
              </div>
              {etat.quotas && etat.quotas.mode !== 'collectif' && <PlafondInvitation inv={i} recharger={charger} />}
              <button className="btn ghost" disabled={busy} onClick={() => retirer(i)}>{tr("Retirer")}</button>
            </div>
          ))}
        </div>
      )}

      {ouverte && (
        <div className="setting-row" style={{ padding: '8px 0 0', gap: 8, flexWrap: 'wrap' }}>
          <input className="input" style={{ flex: '1 1 160px', minWidth: 0, width: 'auto' }} placeholder={tr("Pour qui ? (ex. : Maman)")} maxLength={80}
            value={nom} onChange={(e) => setNom(e.target.value)} aria-label={tr("Nom de la personne invitée")} />
          <select className="input" style={{ flex: '0 0 auto', width: 'auto' }} value={jours} onChange={(e) => setJours(e.target.value)} aria-label={tr("Validité du code")}>
            <option value="7">{tr("code valable 7 jours")}</option>
            <option value="30">{tr("code valable 30 jours")}</option>
            <option value="0">{tr("code sans échéance")}</option>
          </select>
          <button className="btn" disabled={busy || !nom.trim()} onClick={inviter}><Icon name="plus" size={15} /> {tr("Inviter")}</button>
        </div>
      )}

      {nouvelle && (
        <div className="encart-etat neutre" style={{ marginTop: 10 }}>
          <Icon name="info" size={16} />
          <div style={{ minWidth: 0 }}>
            {tr("<1>Invitation de {nom} — affichée une seule fois.</1> Faites scanner ce code, ou envoyez le texte dans un message chiffré. Ne le publiez pas : qui l’a peut recevoir du courrier chez vous, dans les limites de l’invitation. L’échéance ne vaut que pour ouvrir de nouvelles boîtes.{el2}{el3}", { nom: nouvelle.nom, el2: <div ref={qrRef} style={{ margin: '8px 0', background: '#fff', width: 'fit-content', padding: 4 }} />, el3: <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', margin: 0, fontSize: 11.5 }}>{nouvelle.texte}</pre> }, [<b />])}
            <div className="setting-desc" style={{ margin: '6px 0 0' }}>
              {tr("Votre proche la colle dans Crymios, sur le web ou l’application de bureau : Paramètres → Confidentialité → Box maison → « Recevoir chez un proche ». Sur Android, il scanne ce code : Réglages → Box maison → « Lire le QR code de l’invitation ».")}
            </div>
            <div className="conservation-actions">
              <button className="btn ghost" onClick={() => navigator.clipboard?.writeText(nouvelle.texte).then(() => setMsg(tr("Invitation copiée.")), () => setMsg(tr("Copie impossible : sélectionnez le texte.")))}>{tr("Copier")}</button>
              <button className="btn ghost" onClick={() => setNouvelle(null)}>{tr("Masquer")}</button>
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
  const { user, signIdentity, preuveMotDePasse } = useAuth();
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

  // Relier une box, la reprendre ou laisser le central oublier donnent un accès durable au
  // courrier : le serveur demande le mot de passe et le second facteur (audit du 30/11/2026).
  const [demande, setDemande] = useState(null); // { action, titre }
  const [motDePasse, setMotDePasse] = useState('');
  const [code, setCode] = useState('');
  const [preuvePk, setPreuvePk] = useState(null);
  const fermerDemande = () => { setDemande(null); setMotDePasse(''); setCode(''); setPreuvePk(null); };

  const creer = () => {
    if (box && !window.confirm(tr("Créer un nouveau jeton remplace la box actuelle : elle sera déconnectée et devra être relancée avec le nouveau jeton. Continuer ?"))) return;
    setDemande({ action: 'creer', titre: tr("Relier une box à votre compte") });
  };
  const reprendre = () => setDemande({ action: 'reprendre', titre: tr("Reprendre la box") });

  const prouverParPasskey = async () => {
    setErr('');
    try { setPreuvePk(await preuvePasskey()); setCode(''); } catch (e) { setErr(e?.status ? e.message : messagePasskey(e)); }
  };

  const confirmerDemande = () => agir(async () => {
    const preuve = { currentPassword: await preuveMotDePasse(motDePasse), currentCode: code || undefined, currentPasskey: preuvePk || undefined };
    try {
      if (demande.action === 'creer') {
        const r = await api.post('/box', { nom: 'Box maison', ...preuve });
        setJeton(r.jeton); setBox(r.box);
      } else if (demande.action === 'reprendre') {
        const r = await api.post('/box/reprendre', preuve);
        setBox(r.box);
      } else if (demande.action === 'oubli') {
        const r = await api.post('/box/oubli', { actif: true, ...preuve });
        setBox(r.box);
      }
      fermerDemande();
    } catch (e) { setPreuvePk(null); throw e; }
  });

  const retirer = () => agir(async () => {
    const msg = box?.oubli
      ? tr("Le serveur a effacé sa copie du courrier que la box détient : en retirant la box, ce courrier ne sera plus visible sur vos autres appareils. Il reste sur la box elle-même. Retirer quand même ?")
      : tr("Retirer la box ? Votre courrier reste sur le serveur, rien n’est perdu.");
    if (!window.confirm(msg)) return;
    await api.del('/box');
    setJeton(''); setBox(null);
  });

  const reglerOubli = (actif) => {
    if (actif) {
      if (!window.confirm(tr("Le serveur effacera sa copie de chaque message dès que la box l’aura enregistré. Il n’existe pas encore de sauvegarde de la box : si elle tombe en panne ou disparaît, ce courrier est perdu. Activer ?"))) return;
      setDemande({ action: 'oubli', titre: tr("Laisser le serveur oublier ce que la box garde") });
      return;
    }
    agir(async () => { const r = await api.post('/box/oubli', { actif: false }); setBox(r.box); });
  };

  const formulairePreuve = demande && (
    <div className="encart-etat" role="dialog" aria-label={demande.titre} style={{ display: 'block' }}>
      <b>{demande.titre}</b>
      <div className="setting-desc" style={{ marginTop: 4 }}>{tr("Confirmez avec votre mot de passe{v1} : une box peut lire tout votre courrier.", { v1: user?.twoFactorEnabled ? tr(" et votre second facteur") : '' })}</div>
      <input className="input" type="password" value={motDePasse} onChange={(e) => setMotDePasse(e.target.value)} placeholder={tr("Mot de passe actuel")} autoComplete="current-password" style={{ marginTop: 8 }} autoFocus />
      {user?.twoFactorEnabled && (preuvePk
        ? <div className="setting-desc" style={{ marginTop: 8 }}>{tr("Passkey vérifiée.")} <button type="button" className="btn ghost" onClick={() => setPreuvePk(null)}>{tr("Utiliser un code")}</button></div>
        : (<>
          <input className="input" value={code} onChange={(e) => setCode(e.target.value)} placeholder={tr("Code 2FA actuel ou code de récupération")} style={{ marginTop: 8 }} />
          {passkeysPossibles() && <button type="button" className="btn ghost" style={{ marginTop: 6 }} disabled={busy} onClick={prouverParPasskey}>{tr("Utiliser une passkey à la place")}</button>}
        </>))}
      <div className="modal-foot">
        <button className="btn ghost" disabled={busy} onClick={fermerDemande}>{tr("Annuler")}</button>
        <button className="btn" disabled={busy || !motDePasse || (user?.twoFactorEnabled && !preuvePk && !code)} onClick={confirmerDemande}>{busy ? tr("Vérification…") : tr("Confirmer")}</button>
      </div>
    </div>
  );

  if (box === undefined) return null;
  const central = window.location.origin;

  return (
    <div className="ss-section ss-confidentialite conservation" style={{ marginTop: 20 }}>
      <div className="conservation-tete">
        <div className="conservation-pictogramme"><Icon name="archive" size={19} /></div>
        <div>
          <div className="conservation-titre">{tr("Box maison")}</div>
          <div className="conservation-raison">
            {tr("Un petit appareil chez vous (Raspberry Pi, vieux PC) qui reçoit et garde votre courrier. Vos appareils le lisent à travers le serveur, qui ne fait que transmettre. Il n’y a rien à ouvrir sur votre box Internet : c’est la box maison qui se connecte au serveur.")}
          </div>
        </div>
      </div>

      {formulairePreuve}
      {box?.suspendue && (
        <div className="encart-etat alerte" role="status">
          <Icon name="alert" size={16} />
          <div>
            {tr("<1>Box suspendue.</1> Votre mot de passe a changé : par prudence, la box ne lit plus votre courrier tant que vous ne l’avez pas reprise. Elle repartira d’elle-même, sans rien réinstaller.", null, [<b />])}
            <div style={{ marginTop: 8 }}><button className="btn" disabled={busy || !!demande} onClick={reprendre}>{tr("Reprendre la box")}</button></div>
          </div>
        </div>
      )}
      {!box && (
        <div className="conservation-actions">
          <button className="btn" disabled={busy} onClick={creer}><Icon name="plus" size={15} /> {tr("Installer une box")}</button>
        </div>
      )}
      {!box && <RecevoirChezUnProche />}

      {box && (
        <div className={`encart-etat ${box.connectee ? 'accent' : 'alerte'}`} role="status">
          <Icon name={box.connectee ? 'check' : 'alert'} size={16} />
          <div>
            {tr("<1>{nom}</1> — {v2} (vue le {v3}).", { nom: box.nom, v2: box.connectee ? tr("connectée") : 'hors ligne', v3: quand(box.vueLe) }, [<b />])}
            <br />
            {box.oubli
              ? (box.gardeParLeServeur === 0
                ? <>{tr("Le serveur ne garde plus de copie de votre courrier (hors brouillons et envois programmés).")}</>
                : <>{tr("Le serveur garde encore <1>{gardeParLeServeur}</1> message(s), le temps que la box les enregistre.", { gardeParLeServeur: box.gardeParLeServeur }, [<b />])}</>)
              : <>{tr("Le serveur garde aussi une copie de tout votre courrier.")}</>}
            {!box.connectee && <><br />{tr("Tant qu’elle est hors ligne, vos appareils ne voient que ce que le serveur garde encore.")}</>}
            {verifiee && <><br />{tr("<1>Canal chiffré :</1>  {v1}.", { v1: LIBELLE_CANAL[canal.mode] || tr("en attente") }, [<b />])}</>}
          </div>
        </div>
      )}
      {box && !verifiee && <Verification box={box} onCertifiee={(b) => setBox(b)} />}
      {box && verifiee && (canal.mode === 'local' || canal.mode === 'relais') && <Stockage />}
      {box && verifiee && (canal.mode === 'local' || canal.mode === 'relais') && <DroitsDeDepot />}
      {box && verifiee && (canal.mode === 'local' || canal.mode === 'relais') && <MesInvites />}
      {box && verifiee && (canal.mode === 'local' || canal.mode === 'relais') && <AdministrationBox />}
      {box?.connectee && <FichiersPartages />}

      {jeton && (
        <div className="encart-etat neutre" style={{ marginTop: 10 }}>
          <Icon name="info" size={16} />
          <div style={{ minWidth: 0 }}>
            {tr("<1>Jeton de la box — affiché une seule fois.</1> Il permet seulement à la box de relever votre courrier chiffré : ni d’envoyer, ni d’ouvrir votre compte. Sur la box (Raspberry Pi ou tout Linux), collez cette commande dans un terminal :{el1}", { el1: <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', margin: '8px 0 0', fontSize: 12 }}>
{`curl -fsSL ${central}/api/box/installer.sh | sudo bash -s -- ${jeton}`}
            </pre> }, [<b />])}
            <div className="setting-desc" style={{ margin: '8px 0 0' }}>
              {tr("Elle installe tout, démarre la box (et la relance après une coupure de courant), puis affiche son code de vérification. Le code se lit aussi sur la page de la box, depuis n’importe quel appareil de la maison : <1>http://<nom-de-la-box>.local:4799/</1>. Relancer la commande met la box à jour.", null, [<code />])}
            </div>
            <div className="setting-desc" style={{ margin: '10px 0 0' }}>
              {tr("<1>Sur un PC Windows qui reste allumé</1>, dans PowerShell (sans droits d’administrateur, Node 22.5 ou plus récent requis) :", null, [<b />])}
            </div>
            <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', margin: '8px 0 0', fontSize: 12 }}>
{`& ([scriptblock]::Create((irm ${central}/api/box/installer.ps1))) -Jeton ${jeton}`}
            </pre>
            <div className="setting-desc" style={{ margin: '8px 0 0' }}>
              {tr("La box s’installe dans votre profil, démarre avec votre session et se relance si elle s’arrête. Le PC ne doit pas se mettre en veille.")}
            </div>
          </div>
        </div>
      )}

      {box && (
        <>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, margin: '12px 0 4px', fontSize: 13.5 }}>
            <input type="checkbox" checked={box.oubli} disabled={busy} onChange={(e) => reglerOubli(e.target.checked)} />
            {tr("Le serveur efface sa copie dès que la box a le message")}
          </label>
          <div className="setting-desc" style={{ margin: 0 }}>
            {tr("Désactivé par défaut : la sauvegarde de la box n’existe pas encore, et perdre la box, c’est alors perdre ce courrier. Les brouillons, les envois programmés et les pièces jointes reçues de l’extérieur restent sur le serveur, qui en a besoin.")}
          </div>
          <div className="conservation-actions">
            <button className="btn ghost" disabled={busy} onClick={creer}>{tr("Nouveau jeton")}</button>
            <button className="btn ghost" disabled={busy} onClick={retirer}>{tr("Retirer la box")}</button>
          </div>
        </>
      )}
      {err && <div className="conservation-message" style={{ color: 'var(--danger)' }}>{err}</div>}

      <div className="conservation-note">
        <Icon name="lock" size={13} />
        <span>
          {tr("La box ne lit pas votre courrier : il lui arrive chiffré pour vous, et elle n’a pas votre clé. Une fois la box vérifiée, ce que vos appareils lui demandent passe par un canal chiffré de bout en bout : le serveur ne voit plus ce qui circule, seulement qu’un appareil parle à sa box. À la maison, l’application de bureau joint la box directement, sans passer par Internet.")}
        </span>
      </div>
    </div>
  );
}
