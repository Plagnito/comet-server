import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// Le secours serveur d'une pièce jointe chiffrée ne doit RIEN dire du fichier : le vrai nom
// et le vrai type voyagent dans le contenu chiffré et signé du message. Un en-tête qui les
// porte en clair rend le chiffrement du fichier presque décoratif (« bilan-medical.pdf »).
// Compose.jsx est un gros composant sans banc de rendu : on vérifie le dépôt dans sa source.

const source = readFileSync(new URL('../src/components/Compose.jsx', import.meta.url), 'utf8');

function blocDuSecours() {
  const debut = source.indexOf("fetch('/api/attachments', {");
  expect(debut).toBeGreaterThan(-1);
  return source.slice(debut, source.indexOf('body: ct', debut));
}

describe('le secours chiffré d’une pièce jointe', () => {
  it('envoie un nom et un type neutres', () => {
    const bloc = blocDuSecours();
    expect(bloc).toContain("'X-Filename': 'fichier'");
    expect(bloc).toContain("'X-Mimetype': 'application/octet-stream'");
    expect(bloc).not.toMatch(/f\.file\.name|f\.file\.type/);
  });

  it('garde le vrai nom et le vrai type dans le contenu chiffré', () => {
    expect(source).toMatch(/attachments\.push\(\{ transferId, filename: f\.file\.name, size: f\.file\.size, mimetype: f\.file\.type/);
  });
});

// Réception : la copie de secours d'abord. Android n'a pas de pair-à-pair ; demander d'abord au
// pair faisait attendre 20 s (délai de requestFile) avant chaque pièce venue d'un téléphone.
const mail = readFileSync(new URL('../src/modules/Mail.jsx', import.meta.url), 'utf8');

describe('la récupération d’une pièce jointe chiffrée', () => {
  it('demande la copie de secours avant le pair-à-pair', () => {
    const debut = mail.indexOf('async function downloadAttachment(att)');
    expect(debut).toBeGreaterThan(-1);
    const corps = mail.slice(debut, mail.indexOf('async function downloadPiece', debut));
    const secours = corps.indexOf('fetch(`/api/attachments/${att.transferId}`');
    const pair = corps.indexOf('requestFile(');
    expect(secours).toBeGreaterThan(-1);
    expect(pair).toBeGreaterThan(secours);
  });
});
