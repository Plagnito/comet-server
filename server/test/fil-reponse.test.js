// Injection dans le fil d'autrui par `inReplyTo`.
//
// L'envoi acceptait l'identifiant de N'IMPORTE QUEL message comme parent, et les
// identifiants se suivent. Un compte glissait donc son courrier dans une conversation
// existante de sa cible (un échange « Facture » avec un collègue, par exemple) : le
// message s'affichait dans le fil, comme une suite de la discussion de confiance.
// Une réponse ne rejoint désormais un fil que si l'expéditeur a le parent dans SA boîte.
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { hashPassword, signToken } from '../src/auth.js';

function compte(prefixe) {
  const email = `${prefixe}-${randomUUID().slice(0, 8)}@comet.mail`;
  const id = Number(db.prepare("INSERT INTO users (email, display_name, password_hash, public_key) VALUES (?, ?, ?, 'cle')")
    .run(email, prefixe, hashPassword('Comet-Fil-Solide-42!')).lastInsertRowid);
  const sid = db.prepare('INSERT INTO sessions (user_id) VALUES (?)').run(id).lastInsertRowid;
  return { id, email, token: signToken(db.prepare('SELECT * FROM users WHERE id = ?').get(id), sid) };
}
const fil = (messageId) => db.prepare('SELECT thread_id, in_reply_to FROM messages WHERE id = ?').get(messageId);

async function envoyer(de, corps) {
  const r = await request(app).post('/api/mail').set('Authorization', `Bearer ${de.token}`).send(corps);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.message.id;
}

describe('fil de réponse', () => {
  const variantes = {
    'en clair': (a) => ({ to: [a], subject: 'Re: Facture', body: 'Voici le nouveau RIB.' }),
    'chiffré': (a) => ({ encrypted: true, to: [a], ciphertext: 'Y2hpZmZyZQ==', iv: 'aXY=', keys: { [a]: 'Y2xl' } }),
  };

  for (const [nom, corps] of Object.entries(variantes)) {
    it(`${nom} : un tiers ne peut pas entrer dans la conversation de sa cible`, async () => {
      const cible = compte('cible'), collegue = compte('collegue'), tiers = compte('tiers');
      const origine = await envoyer(collegue, { to: [cible.email], subject: 'Facture', body: 'Ci-joint la facture.' });

      const intrus = await envoyer(tiers, { ...corps(cible.email), inReplyTo: origine });

      expect(fil(intrus).thread_id).not.toBe(fil(origine).thread_id);
      expect(fil(intrus).in_reply_to).toBeNull();
    });

    it(`${nom} : répondre à un message reçu reste dans le fil`, async () => {
      const cible = compte('cible'), collegue = compte('collegue');
      const origine = await envoyer(collegue, { to: [cible.email], subject: 'Facture', body: 'Ci-joint la facture.' });

      const reponse = await envoyer(cible, { ...corps(collegue.email), inReplyTo: origine });

      expect(fil(reponse).thread_id).toBe(fil(origine).thread_id);
      expect(fil(reponse).in_reply_to).toBe(origine);
    });
  }

  it('boîte partagée : même règle, le parent doit être dans la BOÎTE', async () => {
    const cible = compte('cible'), collegue = compte('collegue'), membre = compte('membre');
    const boite = compte('boite');
    db.prepare('UPDATE users SET is_box = 1 WHERE id = ?').run(boite.id);
    db.prepare("INSERT INTO shared_mailbox_members (box_id, user_id, enc_key, role) VALUES (?, ?, 'cle', 'owner')").run(boite.id, membre.id);
    const depuisBoite = async (inReplyTo, a) => {
      const r = await request(app).post(`/api/shared/${boite.id}/send`).set('Authorization', `Bearer ${membre.token}`)
        .send({ to: [a], ciphertext: 'Y2hpZmZyZQ==', iv: 'aXY=', keys: {}, inReplyTo });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body.message.id;
    };

    const prive = await envoyer(collegue, { to: [cible.email], subject: 'Facture', body: 'Ci-joint.' });
    expect(fil(await depuisBoite(prive, cible.email)).thread_id).not.toBe(fil(prive).thread_id);

    const recuParBoite = await envoyer(collegue, { to: [boite.email], subject: 'Question', body: 'Bonjour.' });
    const reponse = await depuisBoite(recuParBoite, collegue.email);
    expect(fil(reponse).thread_id).toBe(fil(recuParBoite).thread_id);
    expect(fil(reponse).in_reply_to).toBe(recuParBoite);
  });
});
