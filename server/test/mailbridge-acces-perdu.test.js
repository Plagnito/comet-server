// Comptes mail externes : ce qui se passe quand l'accès au compte est PERDU.
// Symptôme rapporté (24/11/2026) : compte Google « déconnecté au bout de peu de temps »
// et envois en échec. Deux pannes définitives s'y cachaient derrière des messages
// trompeurs et des boucles de nouvelles tentatives :
//  - le fournisseur refuse le jeton de rafraîchissement (`invalid_grant`) ;
//  - le secret scellé n'est plus lisible (clé de scellement changée).
// Aucun réseau : le fournisseur OAuth, nodemailer et la résolution d'hôte sont factices.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

const refreshMock = vi.fn();
vi.mock('../src/services/oauth.js', async (orig) => ({ ...(await orig()), refreshAccessToken: (...a) => refreshMock(...a) }));
vi.mock('../src/services/mail-destination.js', () => ({ destinationMail: async (host) => ({ host }) }));
vi.mock('../src/ws.js', () => ({ notifyUser: vi.fn() }));
const envoiMock = vi.fn();
const transportsCrees = [];
vi.mock('nodemailer', () => ({ default: { createTransport: (opts) => { transportsCrees.push(opts); return { sendMail: (...a) => envoiMock(...a), close() {} }; } } }));

const { db } = await import('../src/db.js');
const { seal } = await import('../src/services/seal.js');
const { sendMail, syncAccount, closeTransport } = await import('../src/services/mailbridge.js');

const erreurOAuth = (code, message = 'Token has been expired or revoked.') => Object.assign(new Error(message), { code, status: 400 });

let userId;
{
  const u = db.prepare("INSERT INTO users (email, display_name, password_hash) VALUES (?, ?, ?)").run('perdu@test.local', 'Perdu', 'x');
  userId = Number(u.lastInsertRowid);
}
let n = 0;
function compteGoogle({ refresh = seal('refresh-1'), access = null, expiry = null } = {}) {
  const email = `g${++n}@gmail.test`;
  const a = db.prepare(`INSERT INTO mail_accounts (user_id, email, imap_host, smtp_host, username, sealed_pass, provider, oauth_refresh, oauth_access, oauth_expiry)
                        VALUES (?, ?, 'imap.gmail.com', 'smtp.gmail.com', ?, ?, 'gmail', ?, ?, ?)`)
    .run(userId, email, email, seal(''), refresh, access, expiry);
  return Number(a.lastInsertRowid);
}
const lire = (id) => db.prepare('SELECT * FROM mail_accounts WHERE id = ?').get(id);
const dansUneHeure = () => new Date(Date.now() + 3600_000).toISOString();

beforeEach(() => { refreshMock.mockReset(); envoiMock.mockReset(); transportsCrees.length = 0; });
afterAll(() => { db.prepare('DELETE FROM users WHERE id = ?').run(userId); });

describe('accès perdu à un compte OAuth', () => {
  it('invalid_grant : échec DÉFINITIF, consigne claire, et on ne redemande plus au fournisseur', async () => {
    const id = compteGoogle();
    refreshMock.mockRejectedValue(erreurOAuth('invalid_grant'));

    const e1 = await sendMail(lire(id), { to: 'x@y.z', text: 'yo' }).catch((e) => e);
    expect(e1.definitif).toBe(true);
    expect(e1.message).toMatch(/Google a retiré l’accès.*Reconnectez-le/);
    const a = lire(id);
    expect(a.acces_perdu).toBe(1);
    expect(a.last_error).toMatch(/Connecter avec Google/);
    expect(refreshMock).toHaveBeenCalledTimes(1);

    // Les essais suivants (sondage, envoi) ne martèlent plus Google.
    const e2 = await syncAccount(lire(id)).catch((e) => e);
    expect(e2.definitif).toBe(true);
    expect(refreshMock).toHaveBeenCalledTimes(1);
    // et la synchro n'ajoute plus le faux conseil « activez l'IMAP »
    expect(e2.message).not.toMatch(/IMAP/);
  });

  it('secret scellé illisible (clé du serveur changée) : accès perdu sans même appeler le fournisseur', async () => {
    const id = compteGoogle({ refresh: 'c2NlbGxlLWF2ZWMtdW5lLWF1dHJlLWNsZWYtcXVpLW5lLXNlLWxpdC1wbHVz' });
    const e = await sendMail(lire(id), { to: 'x@y.z', text: 'yo' }).catch((err) => err);
    expect(e.definitif).toBe(true);
    expect(refreshMock).not.toHaveBeenCalled();
    expect(lire(id).acces_perdu).toBe(1);
  });

  it('panne passagère du fournisseur (réseau, 5xx) : PAS d’accès perdu', async () => {
    const id = compteGoogle();
    refreshMock.mockRejectedValue(Object.assign(new Error('fetch failed'), { code: undefined }));
    const e = await sendMail(lire(id), { to: 'x@y.z', text: 'yo' }).catch((err) => err);
    expect(e.definitif).toBeFalsy();
    expect(lire(id).acces_perdu).toBe(0);
  });

  it('invalid_grant alors qu’une reconnexion vient d’écrire un jeton neuf : on prend le neuf, rien n’est condamné', async () => {
    const id = compteGoogle({ refresh: seal('ancien') });
    const perime = lire(id); // objet lu AVANT la reconnexion
    db.prepare('UPDATE mail_accounts SET oauth_refresh = ? WHERE id = ?').run(seal('neuf'), id);
    refreshMock.mockImplementation(async (_p, rt) => {
      if (rt === 'ancien') throw erreurOAuth('invalid_grant');
      return { access_token: 'acces-neuf', expires_in: 3600 };
    });
    envoiMock.mockResolvedValue({ messageId: '<ok@test>' });
    await sendMail(perime, { to: 'x@y.z', text: 'yo' });
    expect(refreshMock.mock.calls.map((c) => c[1])).toEqual(['ancien', 'neuf']);
    expect(lire(id).acces_perdu).toBe(0);
  });

  it('un seul rafraîchissement à la fois par compte', async () => {
    const id = compteGoogle();
    let liberer;
    refreshMock.mockImplementation(() => new Promise((r) => { liberer = () => r({ access_token: 'acces-a', expires_in: 3600 }); }));
    envoiMock.mockResolvedValue({ messageId: '<ok@test>' });
    const p1 = sendMail(lire(id), { to: 'a@y.z', text: '1' });
    const p2 = sendMail(lire(id), { to: 'b@y.z', text: '2' });
    await new Promise((r) => setTimeout(r, 20));
    liberer();
    await Promise.all([p1, p2]);
    expect(refreshMock).toHaveBeenCalledTimes(1);
    closeTransport(id);
  });

  it('SMTP refuse un jeton non expiré (révoqué entre-temps) : on en redemande un et on réessaie une fois', async () => {
    const id = compteGoogle({ access: seal('acces-revoque'), expiry: dansUneHeure() });
    refreshMock.mockResolvedValue({ access_token: 'acces-frais', expires_in: 3600 });
    envoiMock
      .mockRejectedValueOnce(Object.assign(new Error("Can't create new access token for user"), { code: 'EAUTH' }))
      .mockResolvedValueOnce({ messageId: '<ok@test>' });
    const info = await sendMail(lire(id), { to: 'x@y.z', text: 'yo' });
    expect(info.messageId).toBe('<ok@test>');
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(transportsCrees.map((t) => t.auth.accessToken)).toEqual(['acces-revoque', 'acces-frais']);
    closeTransport(id);
  });
});

describe('accès perdu à un compte par mot de passe', () => {
  it('mot de passe scellé illisible : définitif, avec la consigne de ré-ajouter le compte', async () => {
    const a = db.prepare(`INSERT INTO mail_accounts (user_id, email, imap_host, smtp_host, username, sealed_pass)
                          VALUES (?, 'mdp@test.local', 'imap.test', 'smtp.test', 'mdp@test.local', 'illisible')`).run(userId);
    const id = Number(a.lastInsertRowid);
    const e = await sendMail(lire(id), { to: 'x@y.z', text: 'yo' }).catch((err) => err);
    expect(e.definitif).toBe(true);
    expect(e.message).toMatch(/Ajoutez à nouveau le compte/);
    expect(lire(id).acces_perdu).toBe(1);
  });
});
