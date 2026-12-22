// REMISE DIRECTE PAR DÉFAUT pour un compte neuf (docs/stockage-et-fichiers.md, L5).
//
// Ce que ces tests protègent :
//   • « jamais demandé » confondu avec « refusé » : un refus reposé à chaque lancement, ou
//     un compte neuf à qui l'on ne propose jamais rien ;
//   • des comptes existants sollicités par la mise à jour, alors que la demande vise les
//     nouveaux comptes ;
//   • un compte qui a DÉJÀ la remise directe étiqueté autrement qu'« accepte » ;
//   • une proposition qui survivrait à une réponse.
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { app } from '../src/server.js';
import { db, ajouterChoixRemiseDirecte } from '../src/db.js';
import { hashPassword, signToken } from '../src/auth.js';

function compteNeuf(prefixe) {
  const email = `${prefixe}-${randomUUID().slice(0, 8)}@comet.mail`;
  const id = Number(db.prepare("INSERT INTO users (email, display_name, password_hash, public_key, enc_private_key) VALUES (?, ?, ?, 'pk', 'env')")
    .run(email, prefixe, hashPassword('Comet-Garde-Solide-42!')).lastInsertRowid);
  const sid = db.prepare('INSERT INTO sessions (user_id) VALUES (?)').run(id).lastInsertRowid;
  return { id, token: signToken(db.prepare('SELECT * FROM users WHERE id = ?').get(id), sid) };
}
const auth = (u) => ({ Authorization: `Bearer ${u.token}` });
const etat = async (u) => (await request(app).get('/api/appareils').set(auth(u))).body;

describe('la migration', () => {
  it('étiquette les comptes existants sans les solliciter, et laisse les futurs à NULL', () => {
    const base = new DatabaseSync(':memory:');
    base.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, remise_directe INTEGER NOT NULL DEFAULT 0)');
    base.exec("INSERT INTO users (email, remise_directe) VALUES ('ancien@x', 0), ('garde@x', 1)");

    expect(ajouterChoixRemiseDirecte(base)).toBe(true);
    base.exec("INSERT INTO users (email) VALUES ('neuf@x')");
    const choix = Object.fromEntries(base.prepare('SELECT email, remise_directe_choix AS c FROM users').all().map((r) => [r.email, r.c]));
    expect(choix).toEqual({ 'ancien@x': 'existant', 'garde@x': 'accepte', 'neuf@x': null });

    // Relancée (chaque démarrage), elle ne touche plus à rien.
    base.exec("UPDATE users SET remise_directe_choix = 'refuse' WHERE email = 'ancien@x'");
    expect(ajouterChoixRemiseDirecte(base)).toBe(false);
    expect(base.prepare("SELECT remise_directe_choix AS c FROM users WHERE email = 'ancien@x'").get().c).toBe('refuse');
  });
});

describe('la proposition', () => {
  it('est faite à un compte neuf, jamais demandé', async () => {
    const e = await etat(compteNeuf('neuf'));
    expect(e).toMatchObject({ remiseDirecte: false, choix: null, aProposer: true });
  });

  it('disparaît après un oui', async () => {
    const u = compteNeuf('oui');
    await request(app).post('/api/appareils').set(auth(u)).send({ cle: 'pc', nom: 'PC', plateforme: 'bureau' });
    expect((await request(app).post('/api/appareils/remise-directe').set(auth(u)).send({ actif: true })).status).toBe(200);
    expect(await etat(u)).toMatchObject({ remiseDirecte: true, choix: 'accepte', aProposer: false });
  });

  it('disparaît après un non, et ce non n\'est pas reposé', async () => {
    const u = compteNeuf('non');
    await request(app).post('/api/appareils/remise-directe').set(auth(u)).send({ actif: false });
    expect(await etat(u)).toMatchObject({ remiseDirecte: false, choix: 'refuse', aProposer: false });
  });

  it('activer puis couper compte comme un refus', async () => {
    const u = compteNeuf('change');
    await request(app).post('/api/appareils/remise-directe').set(auth(u)).send({ actif: true });
    await request(app).post('/api/appareils/remise-directe').set(auth(u)).send({ actif: false });
    expect(await etat(u)).toMatchObject({ choix: 'refuse', aProposer: false });
  });

  it('n\'est pas faite à un compte d\'avant la question', async () => {
    const u = compteNeuf('ancien');
    db.prepare("UPDATE users SET remise_directe_choix = 'existant' WHERE id = ?").run(u.id);
    expect(await etat(u)).toMatchObject({ choix: 'existant', aProposer: false });
  });
});
