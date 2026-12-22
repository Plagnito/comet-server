// Correspondant d'un AUTRE serveur Comet : badge, numéro de sécurité, avertissement de
// changement de clé. Le numéro est le même chez les deux personnes : le comparer de vive
// voix (ou par un autre canal) prouve qu'aucun serveur n'a substitué de clé.
import { useCallback, useEffect, useRef, useState } from 'react';
import qrcode from 'qrcode-generator';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { numeroDeSecurite } from '../crypto.js';
import { estVerifie, marquerVerifie } from '../federation.js';
import { codeVerification, controlerCode } from '../verification-qr.js';
import ScannerQr, { lecturePossible } from './ScannerQr.jsx';
import Icon from './Icon.jsx';
import { tr } from '../i18n.js';

let etatPromis = null;
const etatFederation = () => (etatPromis ||= api.get('/federation/etat').catch(() => ({ active: false })));

// Sert aussi pour un compte du MÊME serveur (`personne.cle` = { adresse, publicKey }) :
// c'est le serveur qui distribue les clés de ses comptes, et seul ce numéro comparé hors
// bande permet de vérifier qu'il n'a pas remis la sienne à la place.
export default function VerificationFederee({ personne }) {
  const { user, myPublicKey, signIdentity } = useAuth();
  const f = personne?.federe;
  const locale = !f && personne?.cle?.publicKey && personne.cle.adresse !== user?.email ? personne.cle : null;
  const adresseAutre = f ? personne?.email : locale?.adresse;
  const cleAutre = f ? f.publicKey : locale?.publicKey;
  // Numéro v2 (docs/signature-auteur.md §5) quand les deux correspondants signent : il couvre
  // alors aussi la clé qui signe. La marque « vérifié » porte sur le couple de clés.
  const signAutre = personne?.signPublicKey || null;
  const maSign = signIdentity?.publicKey || null;
  const v2 = !!(signAutre && maSign);
  const marque = v2 ? `${cleAutre}+${signAutre}` : cleAutre;
  const [ouvert, setOuvert] = useState(false);
  const [numero, setNumero] = useState(null);
  const [verifie, setVerifie] = useState(() => (cleAutre ? estVerifie(adresseAutre, marque) : false));
  const [monAdresse, setMonAdresse] = useState(null);
  const [qr, setQr] = useState(null);        // texte du QR affiché
  const [scan, setScan] = useState(false);    // caméra ouverte
  const [colle, setColle] = useState(null);   // texte collé (sans caméra)
  const [resultat, setResultat] = useState(null);
  const qrRef = useRef(null);
  useEffect(() => { setVerifie(cleAutre ? estVerifie(adresseAutre, marque) : false); setNumero(null); }, [adresseAutre, cleAutre, marque]);

  useEffect(() => {
    if (!ouvert || !cleAutre || numero) return;
    const sA = v2 ? maSign : null; const sB = v2 ? signAutre : null;
    if (locale) { setMonAdresse(user.email); numeroDeSecurite(user.email, myPublicKey, adresseAutre, cleAutre, sA, sB).then((n) => setNumero(n || '—')); return; }
    etatFederation().then((etat) => {
      if (!etat.adresse) { setNumero('—'); return; }
      setMonAdresse(etat.adresse);
      numeroDeSecurite(etat.adresse, myPublicKey, adresseAutre, cleAutre, sA, sB).then((n) => setNumero(n || '—'));
    });
  }, [ouvert, cleAutre, numero, myPublicKey, adresseAutre, locale, user?.email, v2, maSign, signAutre]);

  // Les deux côtés du QR : mes clés, et les siennes telles que cet appareil les voit.
  const parties = monAdresse ? {
    moi: { adresse: monAdresse, cle: myPublicKey, sign: maSign },
    autre: { adresse: adresseAutre, cle: cleAutre, sign: signAutre },
  } : null;
  useEffect(() => { setQr(null); setScan(false); setColle(null); setResultat(null); }, [adresseAutre, cleAutre, marque]);
  useEffect(() => {
    if (!qr || !qrRef.current) return;
    try {
      const q = qrcode(0, 'M'); q.addData(qr); q.make();
      qrRef.current.innerHTML = q.createSvgTag({ cellSize: 4, margin: 2 });
      const sv = qrRef.current.querySelector('svg');
      if (sv) { sv.style.width = '180px'; sv.style.height = '180px'; sv.style.display = 'block'; }
    } catch { /* le texte reste copiable */ }
  }, [qr]);
  const controler = useCallback(async (texte) => {
    setScan(false);
    if (!parties) return;
    const r = await controlerCode(texte, parties);
    setResultat(r);
    if (r.ok) { marquerVerifie(adresseAutre, marque, true); setVerifie(true); }
  }, [parties?.moi.adresse, parties?.moi.cle, parties?.moi.sign, parties?.autre.cle, parties?.autre.sign, adresseAutre, marque]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!f && !locale) return null;
  const alerte = !!f?.cleChangeeLe && !verifie;
  const basculer = () => { marquerVerifie(adresseAutre, marque, !verifie); setVerifie(!verifie); };

  return (
    <div className="fed-verif" style={{ marginTop: 8 }}>
      {f ? (
        <span className="verified" title={tr("Livré par le serveur {domaine}, dont la signature a été vérifiée. Le contenu est chiffré de bout en bout : aucun des deux serveurs ne peut le lire.", { domaine: f.domaine })}>
          <Icon name="badge" size={13} /> {f.domaine}{verifie ? tr(" · vérifié") : ''}
        </span>
      ) : verifie && (
        <span className="verified" title={tr("Vous avez comparé le numéro de sécurité avec cette personne.")}><Icon name="badge" size={13} /> {tr("Clé vérifiée")}</span>
      )}
      <button className="btn ghost" style={{ padding: '2px 8px', marginLeft: 6, fontSize: 12 }} onClick={() => setOuvert((v) => !v)}>
        {tr("Numéro de sécurité")}
      </button>
      {alerte && (
        <div className="hint" style={{ color: 'var(--danger)', marginTop: 6 }}>
          {tr("La clé de {email} a changé ({v2}). Comparez à nouveau votre numéro de sécurité.", { email: personne.email, v2: new Date(f.cleChangeeLe + 'Z').toLocaleString() })}
        </div>
      )}
      {ouvert && (
        <div className="hint" style={{ marginTop: 6 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, max-content)', columnGap: 14, fontFamily: 'ui-monospace, monospace', fontSize: 14, letterSpacing: 1, lineHeight: 1.7 }}>
            {(numero || tr("Calcul…")).split(' ').map((g, i) => <span key={i}>{g}</span>)}
          </div>
          <div style={{ margin: '4px 0' }}>{tr("{v1}{v2} voit le même numéro de son côté. S'il diffère, une clé a été substituée : n'écrivez rien de sensible.", { v1: v2 ? tr("Ce numéro couvre aussi les clés qui signent vos messages. ") : '', v2: personne.displayName || personne.email })}</div>
          <button className="btn subtle" style={{ padding: '2px 8px', fontSize: 12 }} onClick={basculer}>
            {verifie ? tr("Retirer la vérification") : tr("Marquer comme vérifié")}
          </button>
          {parties && (
            <div style={{ marginTop: 8 }}>
              <div style={{ marginBottom: 4 }}>{tr("En personne, plus simple : chacun scanne le code de l’autre.")}</div>
              <button className="btn subtle" style={{ padding: '2px 8px', fontSize: 12, marginRight: 6 }}
                onClick={async () => setQr(qr ? null : await codeVerification(parties))}>{qr ? tr("Masquer mon code") : tr("Afficher mon code")}</button>
              {lecturePossible()
                ? <button className="btn subtle" style={{ padding: '2px 8px', fontSize: 12, marginRight: 6 }} onClick={() => { setResultat(null); setScan((v) => !v); }}>{tr("Scanner son code")}</button>
                : null}
              <button className="btn subtle" style={{ padding: '2px 8px', fontSize: 12 }} title={lecturePossible() ? undefined : tr("Ce navigateur ne lit pas les QR codes : collez le texte du code de votre correspondant.")}
                onClick={() => { setResultat(null); setColle(colle == null ? '' : null); }}>
                {tr("Coller son code")}
              </button>
              {qr && (
                <div style={{ marginTop: 6 }}>
                  <div ref={qrRef} style={{ background: '#fff', width: 'fit-content', padding: 4 }} role="img" aria-label={tr("Code de vérification à faire scanner par {v1}", { v1: personne.displayName || adresseAutre })} />
                  <div style={{ fontSize: 11.5, marginTop: 4 }}>{tr("Ce code ne contient que des empreintes de clés publiques : rien de secret.")}</div>
                </div>
              )}
              {scan && <ScannerQr onTexte={controler} onFermer={() => setScan(false)} />}
              {colle != null && (
                <div style={{ marginTop: 6, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <input className="input" style={{ flex: '1 1 220px', fontSize: 12 }} placeholder={tr("crymios-verif:1:…")} value={colle}
                    aria-label={tr("Code de vérification de votre correspondant")} onChange={(e) => setColle(e.target.value)} />
                  <button className="btn subtle" style={{ padding: '2px 8px', fontSize: 12 }} disabled={!colle.trim()} onClick={() => controler(colle)}>{tr("Vérifier")}</button>
                </div>
              )}
              {resultat && (
                <div role="status" style={{ marginTop: 6, color: resultat.ok ? 'var(--success, #15803d)' : 'var(--danger)' }}>
                  {resultat.ok
                    ? tr("Les clés correspondent dans les deux sens : {v1} est désormais vérifié sur cet appareil. Faites aussi scanner votre code, pour la vérification de son côté.", { v1: personne.displayName || adresseAutre })
                    : resultat.message}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
