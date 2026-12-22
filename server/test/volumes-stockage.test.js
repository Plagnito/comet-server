// Volumes de stockage (docs/stockage-et-fichiers.md, lot 1) : disques rapides qui reçoivent
// tout, disques lents qui reçoivent ce qu'on ne lit plus. Ce qui est vérifié ici, c'est
// surtout ce qui ne doit JAMAIS arriver : écrire sur un disque débranché, perdre un fichier
// parce que son disque est absent, effacer l'original d'un déplacement avant d'avoir
// vérifié la copie.
import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import request from 'supertest';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { db } from '../src/db.js';
import { signToken } from '../src/auth.js';

const racine = mkdtempSync(join(tmpdir(), 'comet-volumes-'));
const principal = join(racine, 'attachments');
const ssd = join(racine, 'ssd2');
const hdd = join(racine, 'hdd');
const fichierReglage = join(racine, 'volumes.json');
mkdirSync(principal);
Object.assign(process.env, {
  COMET_ATTACHMENTS_DIR: principal, COMET_VOLUMES_FILE: fichierReglage, COMET_UPLOAD_MIN_FREE_BYTES: '0',
});
delete process.env.COMET_VOLUMES;

let app; let stockage; let sweep;
let admin; let alice; let bob;
const empreinte = (chemin) => createHash('sha256').update(readFileSync(chemin)).digest('hex');
function compte(isAdmin = 0) {
  const email = `vol-${randomUUID().slice(0, 8)}@comet.mail`;
  const id = Number(db.prepare("INSERT INTO users (email, display_name, password_hash, is_admin) VALUES (?, 'Volumes', 'x', ?)").run(email, isAdmin).lastInsertRowid);
  const u = { id, email }; u.token = signToken(u); return u;
}
const deposer = (contenu, qui = alice) => {
  const id = randomUUID();
  return request(app).post('/api/attachments/large').set('Authorization', `Bearer ${qui.token}`)
    .set('Content-Type', 'application/octet-stream').set('X-Transfer-Id', id).set('X-Filename', 'essai.bin')
    .send(Buffer.from(contenu)).then((r) => ({ id, r }));
};
const deposerChiffre = (contenu) => {
  const id = randomUUID();
  return request(app).post('/api/attachments').set('Authorization', `Bearer ${alice.token}`)
    .set('Content-Type', 'application/octet-stream').set('X-Transfer-Id', id).set('X-IV', 'iv').set('X-Size', '1')
    .set('X-To', bob.email).send(Buffer.from(contenu)).then((r) => ({ id, r }));
};
const regler = (corps, qui = admin) => request(app).put('/api/admin/volumes').set('Authorization', `Bearer ${qui.token}`).send(corps);
const lire = (id, qui = bob) => request(app).get(`/api/attachments/${id}`).set('Authorization', `Bearer ${qui.token}`)
  .buffer(true).parse((res, cb) => { const b = []; res.on('data', (c) => b.push(c)); res.on('end', () => cb(null, Buffer.concat(b))); });
const debrancher = (dossier) => renameSync(join(dossier, '.crymios-volume'), join(dossier, '.crymios-volume.ote'));
const rebrancher = (dossier) => renameSync(join(dossier, '.crymios-volume.ote'), join(dossier, '.crymios-volume'));

beforeAll(async () => {
  ({ app } = await import('../src/server.js'));
  stockage = await import('../src/services/attachment-storage.js');
  ({ sweepLargeTransfers: sweep } = await import('../src/routes/attachments.js'));
  admin = compte(1); alice = compte(); bob = compte();
});
afterAll(() => { rmSync(racine, { recursive: true, force: true }); });

describe('volumes de stockage', () => {
  it('sans réglage, tout reste dans le dossier historique', async () => {
    const { id, r } = await deposer('historique');
    expect(r.status).toBe(201);
    expect(existsSync(join(principal, `${id}.bin`))).toBe(true);
    const etat = (await request(app).get('/api/admin/volumes').set('Authorization', `Bearer ${admin.token}`)).body;
    expect(etat.source).toBe('defaut');
    expect(etat.volumes.map((v) => [v.id, v.type, v.disponible])).toEqual([['principal', 'rapide', true]]);
  });

  it('réservé aux administrateurs', async () => {
    expect((await request(app).get('/api/admin/volumes').set('Authorization', `Bearer ${alice.token}`)).status).toBe(403);
    expect((await regler({ volumes: [] }, alice)).status).toBe(403);
  });

  it('refuse un dossier absent sans le créer (un point de montage vide est sur le disque système)', async () => {
    const r = await regler({ volumes: [{ id: 'hdd', chemin: hdd, type: 'lent' }] });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('volume_absent');
    expect(existsSync(hdd)).toBe(false);
  });

  it('refuse des volumes qui se recouvrent', async () => {
    const r = await regler({ volumes: [{ id: 'dedans', chemin: join(principal, 'sous'), type: 'lent' }] });
    expect(r.status).toBe(400);
  });

  it('pose un témoin dans chaque volume et remplit les rapides avant les lents', async () => {
    mkdirSync(ssd); mkdirSync(hdd);
    // Principal plein (place allouée minuscule) : le dépôt suivant va sur le second rapide.
    let r = await regler({ volumes: [{ id: 'principal', place: 1 }, { id: 'ssd2', chemin: ssd }, { id: 'hdd', chemin: hdd, type: 'lent' }], apresJours: 30 });
    expect(r.status).toBe(200);
    expect(readFileSync(join(ssd, '.crymios-volume'), 'utf8').trim()).toBe('ssd2');
    expect(readFileSync(join(hdd, '.crymios-volume'), 'utf8').trim()).toBe('hdd');
    expect(JSON.parse(readFileSync(fichierReglage, 'utf8')).volumes.map((v) => v.id)).toEqual(['principal', 'ssd2', 'hdd']);
    const surSsd = await deposer('vers le second rapide');
    expect(surSsd.r.status).toBe(201);
    expect(existsSync(join(ssd, `${surSsd.id}.bin`))).toBe(true);
    expect(existsSync(join(ssd, `${surSsd.id}.torrent`))).toBe(true);
    expect((await lire(surSsd.id, alice)).body.toString()).toBe('vers le second rapide');

    // Tous les rapides pleins : le lent reçoit.
    r = await regler({ volumes: [{ id: 'principal', place: 1 }, { id: 'ssd2', chemin: ssd, place: 1 }, { id: 'hdd', chemin: hdd, type: 'lent' }] });
    expect(r.status).toBe(200);
    const surHdd = await deposer('vers le lent');
    expect(existsSync(join(hdd, `${surHdd.id}.bin`))).toBe(true);

    // Plus de place nulle part : 507, rien d'écrit.
    r = await regler({ volumes: [{ id: 'principal', place: 1 }, { id: 'ssd2', chemin: ssd, place: 1 }, { id: 'hdd', chemin: hdd, type: 'lent', place: 1 }] });
    const refuse = await deposer('nulle part');
    expect(refuse.r.status).toBe(507);
    for (const d of [principal, ssd, hdd]) expect(existsSync(join(d, `${refuse.id}.bin`))).toBe(false);
  });

  it('refuse de retirer un volume qui contient des fichiers, ou de changer son dossier', async () => {
    let r = await regler({ volumes: [{ id: 'hdd', chemin: hdd, type: 'lent' }] });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('volume_occupe');
    mkdirSync(join(racine, 'ailleurs'));
    r = await regler({ volumes: [{ id: 'ssd2', chemin: join(racine, 'ailleurs') }, { id: 'hdd', chemin: hdd, type: 'lent' }] });
    expect(r.status).toBe(409);
    // Le dossier d'un volume ne peut pas être repris sous un autre nom.
    r = await regler({ volumes: [{ id: 'ssd2', chemin: ssd }, { id: 'hdd', chemin: hdd, type: 'lent' }, { id: 'autre', chemin: join(racine, 'ailleurs') }] });
    expect(r.status).toBe(200);
    r = await regler({ volumes: [{ id: 'ssd2', chemin: ssd }, { id: 'hdd', chemin: hdd, type: 'lent' }, { id: 'encore', chemin: join(racine, 'ailleurs') }] });
    expect(r.status).toBe(409);
    expect((await regler({ volumes: [{ id: 'ssd2', chemin: ssd }, { id: 'hdd', chemin: hdd, type: 'lent' }], apresJours: 30 })).status).toBe(200);
  });

  it('disque débranché : rien n\'y est écrit, ses fichiers sont indisponibles mais jamais perdus', async () => {
    // Principal plein : sans le témoin, ssd2 ne doit RIEN recevoir, même si son dossier existe.
    await regler({ volumes: [{ id: 'principal', place: 1 }, { id: 'ssd2', chemin: ssd }, { id: 'hdd', chemin: hdd, type: 'lent' }] });
    const chiffre = await deposerChiffre('pièce jointe chiffrée');
    expect(chiffre.r.status).toBe(201);
    expect(existsSync(join(ssd, `${chiffre.id}.bin`))).toBe(true);
    debrancher(ssd);
    try {
      const pendant = await deposer('pendant la panne');
      expect(pendant.r.status).toBe(201);
      expect(existsSync(join(ssd, `${pendant.id}.bin`))).toBe(false);
      expect(existsSync(join(hdd, `${pendant.id}.bin`))).toBe(true);
      // La route des pièces chiffrées efface l'entrée d'un fichier MANQUANT : un disque
      // absent doit répondre 503 et ne rien effacer.
      const r = await lire(chiffre.id);
      expect(r.status).toBe(503);
      expect(db.prepare('SELECT COUNT(*) AS n FROM attachments WHERE transfer_id = ?').get(chiffre.id).n).toBe(1);
      const etat = (await request(app).get('/api/admin/volumes').set('Authorization', `Bearer ${admin.token}`)).body;
      expect(etat.volumes.find((v) => v.id === 'ssd2').disponible).toBe(false);
    } finally { rebrancher(ssd); }
    const r = await lire(chiffre.id);
    expect(r.status).toBe(200);
    expect(r.body.toString()).toBe('pièce jointe chiffrée');
  });

  it('une purge sur un disque absent attend son retour, et garde le quota jusque-là', async () => {
    const { id } = await deposer('à purger plus tard');
    expect(existsSync(join(ssd, `${id}.bin`))).toBe(true);
    db.prepare("UPDATE large_transfers SET expires_at = '2000-01-01 00:00:00' WHERE transfer_id = ?").run(id);
    debrancher(ssd);
    try {
      sweep();
      expect(db.prepare('SELECT size FROM attachment_storage WHERE transfer_id = ?').get(id).size).toBeGreaterThan(0);
      expect(db.prepare('SELECT COUNT(*) AS n FROM blob_a_effacer WHERE transfer_id = ?').get(id).n).toBe(3);
      expect((await stockage.maintenirVolumes()).liberes).toBe(0); // toujours absent
    } finally { rebrancher(ssd); }
    expect(existsSync(join(ssd, `${id}.bin`))).toBe(true);
    const rapport = await stockage.maintenirVolumes();
    expect(rapport.liberes).toBe(1);
    expect(existsSync(join(ssd, `${id}.bin`))).toBe(false);
    expect(existsSync(join(ssd, `${id}.torrent`))).toBe(false);
    expect(db.prepare('SELECT size FROM attachment_storage WHERE transfer_id = ?').get(id).size).toBe(0);
    expect(db.prepare('SELECT COUNT(*) AS n FROM blob_a_effacer WHERE transfer_id = ?').get(id).n).toBe(0);
  });

  it('déplace vers le disque lent ce qu\'on ne lit plus, copie vérifiée avant d\'effacer l\'original', async () => {
    await regler({ volumes: [{ id: 'ssd2', chemin: ssd }, { id: 'hdd', chemin: hdd, type: 'lent' }], apresJours: 30 });
    const vieux = await deposer('vieux fichier, plus lu depuis longtemps');
    const recent = await deposer('fichier lu hier');
    expect(existsSync(join(principal, `${vieux.id}.bin`))).toBe(true);
    const avant = empreinte(join(principal, `${vieux.id}.bin`));
    db.prepare("UPDATE blob_volume SET dernier_acces = '2020-01-01 00:00:00' WHERE transfer_id = ?").run(vieux.id);
    db.prepare("UPDATE attachment_storage SET created_at = '2020-01-01 00:00:00' WHERE transfer_id = ?").run(vieux.id);

    const r = await request(app).post('/api/admin/volumes/hierarchiser').set('Authorization', `Bearer ${admin.token}`);
    expect(r.status).toBe(200);
    expect(r.body.deplaces).toBeGreaterThanOrEqual(1);
    expect(r.body.echecs).toEqual([]);
    expect(existsSync(join(principal, `${vieux.id}.bin`))).toBe(false);
    expect(existsSync(join(principal, `${vieux.id}.torrent`))).toBe(false);
    expect(empreinte(join(hdd, `${vieux.id}.bin`))).toBe(avant);
    expect(existsSync(join(hdd, `${vieux.id}.torrent`))).toBe(true);
    expect(existsSync(join(principal, `${recent.id}.bin`))).toBe(true);
    // Toujours lisible, au même endpoint, depuis le disque lent.
    const lu = await lire(vieux.id, alice);
    expect(lu.status).toBe(200);
    expect(lu.body.toString()).toBe('vieux fichier, plus lu depuis longtemps');
    expect((await request(app).get(`/api/attachments/${vieux.id}.torrent`)).status).toBe(200);
  });

  it('un déplacement qui échoue laisse l\'original en place et l\'index inchangé', async () => {
    const { id } = await deposer('destination occupée');
    db.prepare("UPDATE blob_volume SET dernier_acces = '2020-01-01 00:00:00' WHERE transfer_id = ?").run(id);
    db.prepare("UPDATE attachment_storage SET created_at = '2020-01-01 00:00:00' WHERE transfer_id = ?").run(id);
    writeFileSync(join(hdd, `${id}.bin`), 'intrus');
    const rapport = await stockage.maintenirVolumes();
    expect(rapport.echecs.map((e) => e.id)).toContain(id);
    expect(readFileSync(join(principal, `${id}.bin`), 'utf8')).toBe('destination occupée');
    expect(readFileSync(join(hdd, `${id}.bin`), 'utf8')).toBe('intrus');
    expect(stockage.volumes.volumeDe(id)).toBe('principal');
    expect((await lire(id, alice)).body.toString()).toBe('destination occupée');
  });
});
