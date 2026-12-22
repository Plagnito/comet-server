// Aperçus des fichiers chiffrés (client/src/fichiers-apercu.js, carnet #61).
// Ce qui compte ici : une miniature ne fait jamais refuser un envoi (elle tient dans la limite
// du serveur, ou elle tombe), et une miniature venue d'un fichier partagé ne peut pas glisser
// autre chose qu'une image dans la page.
import { describe, it, expect } from 'vitest';
import { webcrypto } from 'node:crypto';
import {
  familleDe, etiquetteDe, apercuPossible, apercuValide, metaAvecApercu, LIMITE_META, PLAFONDS,
} from '../src/fichiers-apercu.js';

// Le même scellement que fichiers-chiffres.js (AES-GCM, IV de 12 octets, base64) : c'est la
// longueur du résultat que le serveur mesure.
const subtle = (globalThis.crypto || webcrypto).subtle;
const b64 = (buf) => Buffer.from(buf).toString('base64');
async function scelleur() {
  const cle = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
  return async (meta) => {
    const iv = (globalThis.crypto || webcrypto).getRandomValues(new Uint8Array(12));
    const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, cle, new TextEncoder().encode(JSON.stringify(meta)));
    return { meta: b64(ct), metaIv: b64(iv) };
  };
}
const image = (n) => `data:image/webp;base64,${'A'.repeat(n)}`;
// Même règle que server/src/routes/fichiers.js (metaValide).
const accepteParLeServeur = (s) => typeof s.meta === 'string' && s.meta.length <= 8192 && /^[A-Za-z0-9+/=:_-]+$/.test(s.meta);

describe('familleDe', () => {
  it('suit le type MIME', () => {
    expect(familleDe({ type: 'fichier', nom: 'x', mime: 'image/png' })).toBe('image');
    expect(familleDe({ type: 'fichier', nom: 'x', mime: 'video/mp4' })).toBe('video');
    expect(familleDe({ type: 'fichier', nom: 'x', mime: 'audio/mpeg' })).toBe('audio');
    expect(familleDe({ type: 'fichier', nom: 'x', mime: 'application/pdf' })).toBe('pdf');
    expect(familleDe({ type: 'fichier', nom: 'x', mime: 'text/plain' })).toBe('texte');
  });
  it('se rabat sur l’extension quand le type manque (envoi depuis Android, vieille version)', () => {
    expect(familleDe({ type: 'fichier', nom: 'Vacances.JPG', mime: '' })).toBe('image');
    expect(familleDe({ type: 'fichier', nom: 'notes.md', mime: '' })).toBe('texte');
    expect(familleDe({ type: 'fichier', nom: 'devis.docx', mime: '' })).toBe('document');
    expect(familleDe({ type: 'fichier', nom: 'sauvegarde.tar.gz', mime: '' })).toBe('archive');
    expect(familleDe({ type: 'fichier', nom: 'sans-extension', mime: '' })).toBe('autre');
  });
  it('reconnaît un dossier', () => {
    expect(familleDe({ type: 'dossier', nom: 'photos.jpg' })).toBe('dossier');
  });
  it('donne une étiquette courte', () => {
    expect(etiquetteDe({ nom: 'rapport.pdf' })).toBe('PDF');
    expect(etiquetteDe({ nom: 'sans-extension' })).toBe('');
  });
});

describe('apercuPossible', () => {
  const f = (o) => ({ type: 'fichier', versionId: 'v1', taille: 1000, mime: '', ...o });
  it('montre images, vidéos, sons, PDF et textes', () => {
    for (const nom of ['a.png', 'a.mp4', 'a.mp3', 'a.pdf', 'a.txt']) expect(apercuPossible(f({ nom })).possible).toBe(true);
  });
  it('ne promet rien pour une archive ou un document bureautique', () => {
    expect(apercuPossible(f({ nom: 'a.zip' })).possible).toBe(false);
    expect(apercuPossible(f({ nom: 'a.docx' })).possible).toBe(false);
  });
  it('renvoie au téléchargement au-delà du plafond, en le disant', () => {
    const r = apercuPossible(f({ nom: 'gros.txt', taille: PLAFONDS.texte + 1 }));
    expect(r).toMatchObject({ possible: false, raison: 'taille', plafond: PLAFONDS.texte });
  });
  it('ne promet pas un format d’image que le navigateur ne décode pas', () => {
    expect(apercuPossible(f({ nom: 'IMG_0001.HEIC', mime: 'image/heic' }))).toMatchObject({ possible: false, raison: 'format' });
  });
  it('rien tant que l’envoi n’est pas terminé', () => {
    expect(apercuPossible(f({ nom: 'a.png', versionId: null })).possible).toBe(false);
  });
});

describe('apercuValide', () => {
  it('accepte une image en base64', () => {
    expect(apercuValide(image(200))).toBe(true);
    expect(apercuValide('data:image/jpeg;base64,/9j/4AAQ==')).toBe(true);
  });
  it('refuse tout ce qui n’est pas une image inoffensive', () => {
    expect(apercuValide('javascript:alert(1)')).toBe(false);
    expect(apercuValide('https://pisteur.example/pixel.png')).toBe(false);
    expect(apercuValide('data:image/svg+xml;base64,PHN2Zz4=')).toBe(false); // SVG : du code possible
    expect(apercuValide('data:text/html;base64,PGgxPg==')).toBe(false);
    expect(apercuValide('data:image/png;base64,AAA" onerror="x')).toBe(false);
    expect(apercuValide(image(LIMITE_META + 10))).toBe(false);
    expect(apercuValide(null)).toBe(false);
    expect(apercuValide({ toString: () => image(10) })).toBe(false);
  });
});

describe('metaAvecApercu', () => {
  it('garde la miniature quand elle tient', async () => {
    const sceller = await scelleur();
    const { meta, scelle } = await metaAvecApercu({ nom: 'photo.jpg', mime: 'image/jpeg' }, image(3000), sceller);
    expect(meta.apercu).toBe(image(3000));
    expect(accepteParLeServeur(scelle)).toBe(true);
  });
  it('la laisse tomber plutôt que de faire refuser l’envoi', async () => {
    const sceller = await scelleur();
    const { meta, scelle } = await metaAvecApercu({ nom: 'photo.jpg', mime: 'image/jpeg' }, image(6400), sceller);
    expect(meta.apercu).toBeUndefined();
    expect(meta.nom).toBe('photo.jpg');
    expect(accepteParLeServeur(scelle)).toBe(true);
  });
  it('tient compte du nom : un nom long réduit la place, jusqu’à faire tomber la miniature', async () => {
    const sceller = await scelleur();
    const court = await metaAvecApercu({ nom: 'a.jpg', mime: 'image/jpeg' }, image(5600), sceller);
    // 255 caractères accentués : jusqu'à deux octets chacun une fois encodés.
    const long = await metaAvecApercu({ nom: `${'é'.repeat(251)}.jpg`, mime: 'image/jpeg' }, image(5600), sceller);
    expect(court.meta.apercu).toBeDefined();
    expect(long.meta.apercu).toBeUndefined();
    expect(accepteParLeServeur(long.scelle)).toBe(true);
  });
  it('ne transporte jamais une miniature douteuse', async () => {
    const sceller = await scelleur();
    const { meta } = await metaAvecApercu({ nom: 'x.png' }, 'javascript:alert(1)', sceller);
    expect(meta).toEqual({ nom: 'x.png' });
  });
  it('retire une ancienne miniature quand on n’en donne pas (renommer un fichier qui n’en a pas)', async () => {
    const sceller = await scelleur();
    const { meta } = await metaAvecApercu({ nom: 'x.png', apercu: image(10) }, null, sceller);
    expect(meta).toEqual({ nom: 'x.png' });
  });
});
