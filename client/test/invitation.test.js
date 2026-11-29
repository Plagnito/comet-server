// Le texte d'une invitation (client/src/invitation.js) : ce que le propriétaire remet à un proche,
// et ce que l'application de l'invité lira. Le format est un contrat entre le web et Android.
import { describe, it, expect } from 'vitest';
import { encoderInvitation, decoderInvitation } from '../src/invitation.js';

const relais = 'https://comet.example/api/box/relais/00112233445566778899aabbccddeeff/depot/v1';
const code = 'ab'.repeat(32);

describe('invitation de box', () => {
  it('aller-retour, préfixe lisible, base64url sans remplissage', () => {
    const t = encoderInvitation({ relais, code });
    expect(t.startsWith('comet-invitation:1:')).toBe(true);
    expect(t.slice('comet-invitation:1:'.length)).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decoderInvitation(`  ${t}\n`)).toEqual({ relais, code });
  });

  it('forme fixée (contrat avec Android) : JSON { v, relais, code } dans cet ordre', () => {
    const t = encoderInvitation({ relais, code });
    const json = Buffer.from(t.slice('comet-invitation:1:'.length), 'base64url').toString();
    expect(json).toBe(JSON.stringify({ v: 1, relais, code }));
  });

  it('refuse ce qui n’est pas une invitation, ou un relais qui mènerait ailleurs', () => {
    const fab = (o) => `comet-invitation:1:${Buffer.from(JSON.stringify(o)).toString('base64url')}`;
    expect(() => decoderInvitation('bonjour')).toThrow(/pas une invitation/);
    expect(() => decoderInvitation('comet-invitation:1:%%%')).toThrow();
    expect(() => decoderInvitation(fab({ v: 2, relais, code }))).toThrow(/invalide/);
    expect(() => decoderInvitation(fab({ v: 1, relais, code: 'court' }))).toThrow(/invalide/);
    for (const r of [
      'javascript:alert(1)',
      'https://comet.example/api/depot/v1',
      'https://user:pw@comet.example/api/box/relais/00112233445566778899aabbccddeeff/depot/v1',
      `${relais}?x=1`,
      'ftp://comet.example/api/box/relais/00112233445566778899aabbccddeeff/depot/v1',
    ]) {
      expect(() => decoderInvitation(fab({ v: 1, relais: r, code })), r).toThrow(/invalide/);
      expect(() => encoderInvitation({ relais: r, code }), r).toThrow();
    }
  });
});
