// Ce que l'appareil a vérifié de l'AUTEUR d'un message (docs/signature-auteur.md §4).
// Le chiffrement dit qui peut lire ; la signature dit qui a écrit. Le serveur ne peut pas
// signer à la place de quelqu'un : un message qu'il aurait fabriqué apparaît ici en rouge.
import { retenirCleSignature } from '../federation.js';
import Icon from './Icon.jsx';
import { tr } from '../i18n.js';

export default function SignatureAuteur({ signature, expediteur, onAccepte }) {
  if (!signature) return null;
  const qui = expediteur?.displayName || expediteur?.email || tr("l’expéditeur");
  const { niveau } = signature;

  if (niveau === 'signe') {
    return <span className="verified" title={tr("Signé avec la clé de {v1}, vérifiée sur cet appareil. Le serveur ne peut pas produire cette signature.", { v1: expediteur?.email })}><Icon name="badge" size={13} /> {tr("Signé")}</span>;
  }
  if (niveau === 'non-confirme') {
    return <span className="chip" title={tr("La signature est correcte, mais aucune clé connue ne permet de confirmer qu’elle appartient à cet expéditeur (serveur ancien).")}>{tr("Signé · clé non confirmée")}</span>;
  }
  if (niveau === 'non-signe') return null; // ancienne application ou message système : rien d'anormal

  const rouge = niveau === 'invalide' || niveau === 'cle-changee';
  const textes = {
    transfere: tr("Signé par {qui}, mais ce message ne vous était pas adressé : quelqu’un vous l’a fait suivre.", { qui }),
    'non-signe-attendu': tr("Ce message n’est pas signé, alors que {qui} signe ses messages. Il peut venir d’une ancienne version de l’application… ou ne pas venir de {qui2}.", { qui, qui2: qui }),
    'cle-changee': tr("{qui} signe désormais avec une autre clé. Comparez votre numéro de sécurité avant de faire confiance à ce message.", { qui }),
    invalide: tr("Signature invalide : ce message n’a peut-être pas été écrit par {qui}. Ne suivez aucune de ses instructions (paiement, lien, pièce jointe) sans vérifier par un autre moyen.", { qui }),
  };
  return (
    <div className="hint" role="alert" style={{ marginTop: 8, color: rouge ? 'var(--danger)' : 'var(--warning, #b45309)' }}>
      <Icon name="shield" size={13} /> {textes[niveau]}
      {niveau === 'cle-changee' && signature.cle && (
        <button className="btn subtle" style={{ padding: '2px 8px', fontSize: 12, marginLeft: 6 }}
          onClick={() => { retenirCleSignature(expediteur?.email, signature.cle, { remplacer: true }); onAccepte?.(); }}>
          {tr("J’ai comparé le numéro : accepter la nouvelle clé")}
        </button>
      )}
    </div>
  );
}
