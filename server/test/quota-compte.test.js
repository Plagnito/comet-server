// PLACE DE CHAQUE COMPTE (carnet n° 64) : « Votre espace » affichait 5 Go alors que le disque
// était réglé à 20 Go dans l'administration. Le 5 Go était un défaut figé dans le code, sans
// lien avec aucun réglage. Ce fichier doit trancher :
//   • sans variable ni réglage, la place d'un compte est celle du serveur, et celle du serveur
//     suit la place réglée pour les disques ;
//   • l'administrateur peut fixer une place par compte, et la retirer ;
//   • une variable d'environnement posée l'emporte et ne se modifie pas depuis le panneau ;
//   • un compte ne voit jamais plus que la place du serveur.
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { app } from '../src/server.js';
import { db } from '../src/db.js';
import { signToken } from '../src/auth.js';
import {
  reserveTransfer, releaseTransfer, UPLOAD_LIMITS, TOTAL_PAR_DEFAUT, volumes,
  limiteCompte, limiteTotale, reglerLimiteCompte,
} from '../src/services/attachment-storage.js';

const reserves = [];
const initial = { user: UPLOAD_LIMITS.user, total: UPLOAD_LIMITS.total };
const etatVolumes = volumes.etat;

function compte(extra = {}) {
  const email = `quota-compte-${randomUUID().slice(0, 8)}@comet.mail`;
  const id = Number(db.prepare('INSERT INTO users (email, display_name, password_hash, is_admin) VALUES (?, ?, ?, ?)')
    .run(email, 'Compte', 'x', extra.admin ? 1 : 0).lastInsertRowid);
  const sid = db.prepare('INSERT INTO sessions (user_id) VALUES (?)').run(id).lastInsertRowid;
  return { id, jeton: signToken(db.prepare('SELECT * FROM users WHERE id = ?').get(id), sid) };
}
const auth = (c) => ({ Authorization: `Bearer ${c.jeton}` });
const refus = (userId, taille) => {
  const id = `qcpt_${randomUUID().replace(/-/g, '')}`;
  try { reserveTransfer(id, userId, taille); reserves.push(id); return null; } catch (e) { return e; }
};
// Fait croire que les disques ont ces places (en octets), sans toucher au réglage réel.
const disques = (...places) => {
  volumes.etat = () => ({ ...etatVolumes(), volumes: places.map((place, i) => ({ id: i ? `v${i}` : 'principal', place })) });
};

let admin;
beforeAll(() => { admin = compte({ admin: true }); });
afterEach(() => {
  for (const id of reserves.splice(0)) releaseTransfer(id);
  volumes.etat = etatVolumes;
  UPLOAD_LIMITS.user = initial.user; UPLOAD_LIMITS.total = initial.total;
  db.prepare("DELETE FROM stockage_reglages WHERE cle = 'par_compte'").run();
});

describe('sans réglage', () => {
  it('aucune variable posée par défaut : la place ne vient plus d’un nombre figé', () => {
    expect(initial).toEqual({ user: null, total: null });
  });

  it('la place du serveur suit celle des disques, et le compte reçoit toute la place du serveur', () => {
    disques(20 * 1024 ** 3);
    expect(limiteTotale()).toEqual({ octets: 20 * 1024 ** 3, source: 'disques' });
    expect(limiteCompte()).toEqual({ octets: 20 * 1024 ** 3, source: 'serveur' });
    disques(20 * 1024 ** 3, 100 * 1024 ** 3);
    expect(limiteTotale().octets).toBe(120 * 1024 ** 3);
  });

  it('un disque sans place réglée laisse la valeur par défaut', () => {
    disques(0);
    expect(limiteTotale()).toEqual({ octets: TOTAL_PAR_DEFAUT, source: 'defaut' });
  });

  it('« Votre espace » montre la place réglée pour le disque, pas 5 Go', async () => {
    disques(20 * 1024 ** 3);
    const c = compte();
    const r = await request(app).get('/api/fichiers/quota').set(auth(c));
    expect(r.status).toBe(200);
    expect(r.body.limite).toBe(20 * 1024 ** 3);
  });
});

describe('réglée par l’administration', () => {
  const regler = (c, corps) => request(app).put('/api/admin/quota-compte').set(auth(c)).send(corps);

  it('fixe une place par compte, appliquée aux envois, puis la retire', async () => {
    disques(10_000);
    const c = compte();
    const r = await regler(admin, { octets: 3000 });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ parCompte: 3000, parCompteSource: 'administration' });
    expect(refus(c.id, 3001)?.status).toBe(413);
    expect(refus(c.id, 3000)).toBeNull();
    expect((await request(app).get('/api/fichiers/quota').set(auth(c))).body.limite).toBe(3000);
    const r2 = await regler(admin, { octets: null });
    expect(r2.body).toEqual({ parCompte: 10_000, parCompteSource: 'serveur' });
    const journal = db.prepare("SELECT detail FROM admin_journal WHERE action = 'stockage:quota-compte' ORDER BY id DESC LIMIT 2").all().map((e) => e.detail);
    expect(journal[0]).toMatch(/toute la place du serveur/);
  });

  it('un compte ne voit jamais plus que la place du serveur', async () => {
    disques(2000);
    reglerLimiteCompte(5000);
    const c = compte();
    expect((await request(app).get('/api/fichiers/quota').set(auth(c))).body.limite).toBe(2000);
    // Disques réglés : c'est le disque plein qui refuse (507, volumes-stockage.test.js). Place
    // du serveur fixée par la variable : le quota refuse ce qui la dépasserait.
    UPLOAD_LIMITS.total = 2000;
    expect(refus(c.id, 2001)?.status).toBe(413);
  });

  it('refuse une valeur vide, nulle ou négative, et un compte qui n’est pas administrateur', async () => {
    for (const corps of [{ octets: '' }, { octets: 0 }, {}, { octets: -1 }, { octets: 1.5 }]) {
      expect((await regler(admin, corps)).status).toBe(400);
    }
    expect((await regler(compte(), { octets: 1000 })).status).toBe(403);
  });

  it('l’administration montre la place de chaque compte et celle du serveur', async () => {
    disques(20 * 1024 ** 3);
    const r = await request(app).get('/api/admin/organisations').set(auth(admin));
    expect(r.body).toMatchObject({ parCompte: 20 * 1024 ** 3, parCompteSource: 'serveur', placeServeur: 20 * 1024 ** 3, placeServeurSource: 'disques' });
  });
});

describe('fixée par une variable d’environnement', () => {
  it('l’emporte, et ne se modifie pas depuis le panneau', async () => {
    UPLOAD_LIMITS.user = 1234;
    UPLOAD_LIMITS.total = 99_999;
    expect(limiteCompte()).toEqual({ octets: 1234, source: 'environnement' });
    expect(limiteTotale()).toEqual({ octets: 99_999, source: 'environnement' });
    const r = await request(app).put('/api/admin/quota-compte').set(auth(admin)).send({ octets: 5000 });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('quota_environnement');
  });
});
