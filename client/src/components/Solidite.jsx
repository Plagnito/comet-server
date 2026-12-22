// Indicateur de solidité d'un mot de passe neuf (création de compte, premier mot de passe
// Comet après Atlas). Il applique EXACTEMENT la règle de motdepasse.js — 10 caractères au
// moins, score zxcvbn ≥ 2, en pénalisant l'adresse et le nom — pour que ce que l'écran
// annonce et ce que la création refuse ne se contredisent jamais.
//
// Le mot de passe chiffre tout le courrier : quelqu'un qui volerait la base pourrait tester
// des mots de passe hors ligne contre la clé privée enveloppée. Sa solidité est donc la
// vraie protection, d'où un conseil concret plutôt qu'une simple couleur.
import { useEffect, useState } from 'react';
import { MIN_LEN, MIN_SCORE } from '../motdepasse.js';
import { tr } from '../i18n.js';

const NIVEAUX = [
  { nom: tr("Trop faible"), couleur: '#f87171', conseil: tr("Trop facile à deviner : un mot courant, un prénom, une date ou une suite.") },
  { nom: tr("Faible"), couleur: '#fb923c', conseil: tr("Ajoutez des mots : une phrase de quatre mots se retient et résiste bien.") },
  { nom: tr("Correct"), couleur: '#facc15', conseil: tr("Acceptable. Quelques caractères de plus le rendraient solide.") },
  { nom: tr("Solide"), couleur: '#4ade80', conseil: tr("Bon mot de passe. Ne l’utilisez pour rien d’autre.") },
  { nom: tr("Excellent"), couleur: '#22c55e', conseil: tr("Excellent. Gardez-le précieusement : il chiffre votre courrier.") },
];

let zxcvbnCharge = null; // le dictionnaire (~800 ko) n'est chargé qu'une fois, et seulement ici
const chargerZxcvbn = () => (zxcvbnCharge ??= import('zxcvbn').then((m) => m.default));

/** { score 0..4, court } pour `motDePasse`, ou null s'il est vide. */
export async function evaluerMotDePasse(motDePasse, indices = []) {
  const pw = String(motDePasse || '');
  if (!pw) return null;
  const zxcvbn = await chargerZxcvbn();
  const { score } = zxcvbn(pw, indices.filter(Boolean).map((x) => String(x)));
  return { score, court: pw.length < MIN_LEN, suffisant: pw.length >= MIN_LEN && score >= MIN_SCORE };
}

export default function Solidite({ motDePasse, indices = [], texteVide }) {
  const [eval_, setEval] = useState(null);
  const cle = indices.join('\n');
  useEffect(() => {
    let vivant = true;
    evaluerMotDePasse(motDePasse, indices).then((e) => { if (vivant) setEval(e); }).catch(() => {});
    return () => { vivant = false; };
  }, [motDePasse, cle]); // eslint-disable-line react-hooks/exhaustive-deps

  // Trop court : jamais au-dessus de « Trop faible », quel que soit le score.
  const score = !eval_ ? null : eval_.court ? 0 : eval_.score;
  const n = score == null ? null : NIVEAUX[score];
  const conseil = !eval_ ? texteVide
    : eval_.court ? tr("{MIN_LEN} caractères au moins ({length} pour l’instant).", { MIN_LEN, length: String(motDePasse).length })
    : n.conseil;
  return (
    <div className="cx-solidite" aria-live="polite">
      <div className="cx-barres" aria-hidden="true">
        {[0, 1, 2, 3].map((i) => (
          <span key={i} style={n && (i < score || (score === 0 && i === 0)) ? { background: n.couleur } : undefined} />
        ))}
      </div>
      <div className="cx-verdict">
        <span>{conseil}</span>
        {n && <b style={{ color: n.couleur }}>{n.nom}</b>}
      </div>
    </div>
  );
}
