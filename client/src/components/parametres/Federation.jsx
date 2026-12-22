// Paramètres → Autres serveurs : joignable depuis les autres serveurs Crymios, et déménagement.
import { useAuth } from '../../auth.jsx';
import { passkeysPossibles } from '../../passkey.js';
import Icon from '../Icon.jsx';
import Demenagement from '../Demenagement.jsx';
import { tr } from '../../i18n.js';

export default function Federation({ fedEtat, passkeys }) {
  const { user } = useAuth();
  const enabled = user.twoFactorEnabled;
  const passkeyIci = passkeys.some((p) => p.ici) && passkeysPossibles();
  return (
    <>
        {/* Fédération : joignable depuis les autres serveurs Comet */}
        {fedEtat?.active && (
          <div className="ss-section ss-federation" style={{ marginTop: 20 }}>
            <div className="setting-title" style={{ display: 'flex', alignItems: 'center', gap: 7 }}><Icon name="mail" size={16} /> {tr("Autres serveurs Crymios")}</div>
            {fedEtat.adresse
              ? <div className="setting-desc">{tr("Depuis un autre serveur Crymios, on vous écrit à <1>{adresse}</1> — chiffré de bout en bout, livré directement de serveur à serveur, sans intermédiaire.", { adresse: fedEtat.adresse }, [<b />])}</div>
              : <div className="setting-desc">{tr("Votre adresse n'est pas joignable depuis les autres serveurs Crymios (seuls les comptes en @crymios.mail, @comet.mail ou @{domaine} le sont).", { domaine: fedEtat.domaine })}</div>}
            <div className="setting-desc" style={{ marginTop: 8 }}>{tr("Empreinte de ce serveur ({domaine}) — celle que les autres serveurs mémorisent :", { domaine: fedEtat.domaine })}</div>
            <div className="secret-box" style={{ fontSize: 14, letterSpacing: 1 }}>{fedEtat.empreinteServeur}</div>
            <Demenagement adresse={fedEtat.adresse} facteurRequis={enabled} passkeyIci={passkeyIci} />
          </div>
        )}
        {fedEtat?.erreur && <div className="hint" style={{ color: 'var(--danger)', marginTop: 8 }}>{tr("Fédération indisponible : {erreur}", { erreur: fedEtat.erreur })}</div>}
    </>
  );
}
