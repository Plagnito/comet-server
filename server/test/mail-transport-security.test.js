// Régression : aucune connexion mail non-TLS implicite ne peut rester en clair.
// Ce test ne contacte aucun serveur externe et ne manipule aucun secret réel.
import { describe, it, expect } from 'vitest';
import { PORTS_MAIL } from '../src/services/mail-destination.js';
import { imapSecurity, smtpSecurity } from '../src/services/mail-transport-security.js';

describe('connexion chiffrée obligatoire pour comptes mail', () => {
  it.each(PORTS_MAIL.imap)('IMAP %i : TLS direct ou STARTTLS exigé', (port) => {
    const policy = imapSecurity(port);
    if (port === 993) expect(policy).toEqual({ secure: true, doSTARTTLS: false });
    else expect(policy).toEqual({ secure: false, doSTARTTLS: true });
  });

  it.each(PORTS_MAIL.smtp)('SMTP %i : TLS direct ou STARTTLS exigé', (port) => {
    const policy = smtpSecurity(port);
    if (port === 465) expect(policy).toEqual({ secure: true, requireTLS: false });
    else expect(policy).toEqual({ secure: false, requireTLS: true });
  });

  it('ports personnalisés : jamais de connexion en clair sans STARTTLS', () => {
    for (const port of [1143, 1993, 1587, 2465]) {
      expect(imapSecurity(port).secure || imapSecurity(port).doSTARTTLS).toBe(true);
      expect(smtpSecurity(port).secure || smtpSecurity(port).requireTLS).toBe(true);
    }
  });
});
