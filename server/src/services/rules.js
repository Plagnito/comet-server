import { db } from '../db.js';
import { cleanTarget } from './categories.js';

// Une règle de tri combine jusqu'à deux critères (tous deux requis s'ils sont remplis) :
//
//   • l'EXPÉDITEUR — adresse exacte ou domaine « @exemple.com ». C'est la seule
//     métadonnée que le serveur voit sur du courrier chiffré.
//   • un MOT DANS L'OBJET — uniquement sur le courrier que le serveur peut lire (courrier
//     externe reçu par la passerelle, messages système). Un message chiffré de bout en
//     bout n'a pas d'objet côté serveur : une règle « objet » ne le touche JAMAIS. C'est
//     voulu (loi E2EE-COMPUTE) et l'écran de réglages le dit.
//
// L'expéditeur testé est l'adresse AFFICHÉE (`messages.from_email`) quand elle existe :
// sur le courrier externe, le compte expéditeur est le « facteur » technique, et filtrer
// sur son adresse ferait matcher tout le dehors ou rien. On teste aussi l'adresse du
// compte, pour qu'une règle écrite avant un changement d'alias continue de marcher.
function senderMatches(pattern, addresses) {
  const m = String(pattern || '').trim().toLowerCase();
  if (!m) return true; // critère absent
  return addresses.some((a) => (m.startsWith('@') ? a.endsWith(m) : a === m));
}

function subjectMatches(word, msg) {
  const w = String(word || '').trim().toLowerCase();
  if (!w) return true; // critère absent
  if (msg.is_encrypted) return false; // l'objet n'existe pas pour le serveur
  return String(msg.subject || '').toLowerCase().includes(w);
}

export function ruleMatches(rule, msg, senderEmail) {
  if (!String(rule.match_from || '').trim() && !String(rule.match_subject || '').trim()) return false;
  const addresses = [msg.from_email, senderEmail].filter(Boolean).map((a) => String(a).toLowerCase());
  return senderMatches(rule.match_from, addresses) && subjectMatches(rule.match_subject, msg);
}

const loadItem = (itemId) => db.prepare(`
  SELECT mi.id, mi.user_id, m.subject, m.is_encrypted, m.from_email, u.email AS sender_email
    FROM mail_items mi
    JOIN messages m ON m.id = mi.message_id
    LEFT JOIN users u ON u.id = m.sender_id
   WHERE mi.id = ?`).get(itemId);

/** Applique les actions d'une règle à un élément de boîte. Rend vrai si quelque chose a changé. */
export function applyRuleActions(rule, itemId) {
  const sets = [], params = [];
  const dest = rule.action_folder === 'trash' ? 'trash' : cleanTarget(rule.user_id, rule.action_folder);
  if (dest) { sets.push('folder = ?'); params.push(dest); }
  if (rule.action_star) sets.push('is_starred = 1');
  if (rule.action_read) sets.push('is_read = 1');
  if (!sets.length) return false;
  params.push(itemId);
  db.prepare(`UPDATE mail_items SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  return true;
}

// Applique la première règle correspondante à un élément de boîte fraîchement livré.
// `senderId` est gardé pour la compatibilité des appelants ; l'élément porte tout le reste.
// Ne lève jamais : un échec de règle ne doit pas empêcher la livraison du message.
export function applyRules(userId, senderId, itemId) {
  try {
    const it = loadItem(itemId);
    if (!it) return null;
    const rules = db.prepare('SELECT * FROM mail_rules WHERE user_id = ? AND enabled = 1 ORDER BY id').all(userId);
    const rule = rules.find((r) => ruleMatches(r, it, it.sender_email));
    if (!rule) return null;
    applyRuleActions(rule, itemId);
    return rule;
  } catch (e) {
    console.error('applyRules failed:', e.message);
    return null;
  }
}

/**
 * Rejoue UNE règle sur le courrier déjà présent dans la boîte de réception (bouton
 * « Appliquer aux messages existants »). Seule la boîte de réception est visitée : une
 * règle ne doit pas aller repêcher ce que l'utilisateur a déjà rangé ou jeté.
 */
export function applyRuleToInbox(rule) {
  const items = db.prepare(`
    SELECT mi.id, m.subject, m.is_encrypted, m.from_email, u.email AS sender_email
      FROM mail_items mi
      JOIN messages m ON m.id = mi.message_id
      LEFT JOIN users u ON u.id = m.sender_id
     WHERE mi.user_id = ? AND mi.folder = 'inbox'`).all(rule.user_id);
  let n = 0;
  for (const it of items) if (ruleMatches(rule, it, it.sender_email) && applyRuleActions(rule, it.id)) n++;
  return n;
}
