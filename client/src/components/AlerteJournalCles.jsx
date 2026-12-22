import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { clePubliqueDe, clePubliquePQ, memeCleRsa } from '../crypto.js';
import { surveillerMesCles, lireAlertes, garderAlertes, acquitterAlertes, lirePreuves, EVENEMENT } from '../transparence-client.js';
import { tr } from '../i18n.js';

// Surveillance de ses PROPRES clés dans le journal de transparence (docs/transparence-cles.md).
// Une fois le compte ouvert, l'appareil relit les clés publiées à son adresse et les compare à
// celles qu'il détient : une clé qu'il n'a pas publiée est une alerte, gardée jusqu'à ce que
// la personne l'acquitte. Les clés comparées sont celles que cet appareil a OUVERTES (clé
// privée, identité, X-Wing) : ce que le serveur dit de nous n'est repris que s'il y correspond.
const CLE_VU = 'comet.transparence.moi';
const lire = (k, d) => { try { return JSON.parse(localStorage.getItem(k) || 'null') ?? d; } catch { return d; } };
const ecrire = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* stockage indisponible */ } };

export default function AlerteJournalCles() {
  const { user, privateKey, signIdentity } = useAuth();
  const [alertes, setAlertes] = useState(() => lireAlertes(user?.email));
  const [preuves, setPreuves] = useState(() => lirePreuves());
  const [copie, setCopie] = useState(false);

  // Une alerte peut naître ailleurs (en lisant un message, en envoyant) : on se tient au courant.
  useEffect(() => {
    const maj = () => { setAlertes(lireAlertes(user?.email)); setPreuves(lirePreuves()); };
    window.addEventListener(EVENEMENT, maj);
    return () => window.removeEventListener(EVENEMENT, maj);
  }, [user?.email]);

  useEffect(() => {
    if (!user?.email || !privateKey || !signIdentity) return undefined;
    let actif = true;
    (async () => {
      const vus = lire(CLE_VU, {});
      const historique = await api.get('/transparence/moi');
      const pq = clePubliquePQ(privateKey);
      // Ma clé RSA telle que le serveur l'a enregistrée si c'est bien la mienne (même module :
      // l'écriture exacte peut venir d'un autre client), sinon recalculée depuis ma clé privée.
      const maRsa = user.publicKey && (await memeCleRsa(privateKey, user.publicKey)) ? user.publicKey : await clePubliqueDe(privateKey);
      const r = await surveillerMesCles(historique, {
        mesCles: { rsa: [maRsa], sign: [signIdentity.publicKey], pq: pq ? [pq] : [] },
        depuis: Number.isInteger(vus[user.email]) ? vus[user.email] : -1,
        obtenirCoherence: async (de, a) => (await api.get(`/transparence/coherence?de=${de}&a=${a}`)).preuve,
      });
      if (!actif) return;
      ecrire(CLE_VU, { ...lire(CLE_VU, {}), [user.email]: r.jusqua });
      garderAlertes(user.email, r.alertes, r.preuves);
    })().catch(() => { /* serveur ancien (404) ou hors ligne : on réessaiera à la prochaine ouverture */ });
    return () => { actif = false; };
  }, [user?.email, privateKey, signIdentity]);

  if (!alertes.length) return null;
  const acquitter = () => { acquitterAlertes(user.email); setAlertes([]); };
  // Les têtes signées qui prouvent l'équivoque : n'importe qui peut les revérifier avec
  // scripts/temoin-transparence.mjs --preuve (docs/transparence-cles.md).
  const copierPreuve = async () => {
    try { await navigator.clipboard.writeText(JSON.stringify(preuves.at(-1), null, 2)); setCopie(true); } catch { /* presse-papiers refusé */ }
  };
  return (
    <div role="alert" style={{
      position: 'fixed', left: '50%', top: 18, transform: 'translateX(-50%)', zIndex: 9999,
      maxWidth: 560, padding: '12px 16px', borderRadius: 10, background: '#3a1620', color: '#fbe7ea',
      border: '1px solid #8a2c3f', boxShadow: '0 8px 30px rgba(0,0,0,.35)', fontSize: 13.5,
    }}>
      <strong style={{ display: 'block', marginBottom: 6 }}>{tr("Journal des clés : quelque chose ne va pas")}</strong>
      {alertes.map((a) => <p key={a} style={{ margin: '0 0 6px' }}>{a}</p>)}
      <button onClick={acquitter} style={{
        marginTop: 4, background: '#8a2c3f', color: '#fff', border: 0, borderRadius: 8,
        padding: '6px 12px', fontWeight: 600, cursor: 'pointer',
      }}>{tr("J’ai compris")}</button>
      {preuves.length > 0 && (
        <button onClick={copierPreuve} style={{
          marginTop: 4, marginLeft: 8, background: 'transparent', color: '#fbe7ea', border: '1px solid #8a2c3f',
          borderRadius: 8, padding: '6px 12px', fontWeight: 600, cursor: 'pointer',
        }}>{copie ? tr("Preuve copiée") : tr("Copier la preuve")}</button>
      )}
    </div>
  );
}
