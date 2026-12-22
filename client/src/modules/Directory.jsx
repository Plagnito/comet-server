import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import { keyFingerprint } from '../crypto.js';
import { Avatar, PRESENCE } from '../components/shell-meta.jsx';
import Icon from '../components/Icon.jsx';
import MonEntreprise from '../components/MonEntreprise.jsx';
import { tr, locale } from '../i18n.js';

export default function Directory({ query, openCompose, onlineIds }) {
  const { user, refreshUser } = useAuth();
  const [users, setUsers] = useState([]);
  const [added, setAdded] = useState({});
  const [fps, setFps] = useState({}); // userId -> empreinte (ou undefined = masqué)
  const [invites, setInvites] = useState({ received: [], sent: [], canInvite: false });
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteMsg, setInviteMsg] = useState('');

  const loadInvites = () => api.get('/invites').then(setInvites).catch(() => {});
  useEffect(() => { loadInvites(); }, []);

  async function sendInvite(e) {
    e.preventDefault(); setInviteMsg('');
    try { await api.post('/invites', { email: inviteEmail.trim() }); setInviteEmail(''); setInviteMsg(tr("Invitation envoyée.")); loadInvites(); }
    catch (err) { setInviteMsg(err.message); }
  }
  async function acceptInvite(id) {
    setInviteMsg('');
    try { await api.post(`/invites/${id}/accept`); await refreshUser(); loadInvites(); }
    catch (err) { setInviteMsg(err.message); }
  }
  async function declineInvite(id) { try { await api.post(`/invites/${id}/decline`); loadInvites(); } catch {} }
  async function revokeInvite(id) { try { await api.del(`/invites/${id}`); loadInvites(); } catch {} }

  // Adresses e-mail pro de l'équipe (<user>@<org>.mail).
  const [orgMail, setOrgMail] = useState(null);
  const [domainInput, setDomainInput] = useState('');
  const [motifInput, setMotifInput] = useState('');
  const [changer, setChanger] = useState(false); // formulaire de demande alors qu'un domaine est actif
  const [omMsg, setOmMsg] = useState('');
  const loadOrgMail = () => api.get('/org-mail').then(setOrgMail).catch(() => {});
  useEffect(() => { loadOrgMail(); }, []);
  // Le domaine se DEMANDE : un administrateur du serveur l'accepte ou le refuse.
  async function saveDomain(e) {
    e.preventDefault(); setOmMsg('');
    try {
      await api.post('/org-mail', { domain: domainInput.trim(), motif: motifInput.trim() });
      setDomainInput(''); setMotifInput(''); setChanger(false);
      setOmMsg(tr("Demande envoyée. Vous recevrez la réponse par message.")); loadOrgMail();
    } catch (err) { setOmMsg(err.message); }
  }
  async function cancelRequest() {
    setOmMsg('');
    try { await api.del('/org-mail/demande'); loadOrgMail(); } catch (err) { setOmMsg(err.message); }
  }
  async function disableDomain() {
    if (!window.confirm(tr("Désactiver le domaine pro ? Les adresses pro seront retirées."))) return;
    try { await api.del('/org-mail'); setOmMsg(tr("Domaine pro désactivé.")); loadOrgMail(); } catch (err) { setOmMsg(err.message); }
  }
  async function reprovision(m) {
    const local = window.prompt(tr("Partie avant @ pour {name} :", { name: m.name }), (m.proEmail || '').split('@')[0] || '');
    if (local == null) return;
    try { await api.post('/org-mail/provision', { userId: m.id, local }); loadOrgMail(); } catch (err) { setOmMsg(err.message); }
  }

  // Boîtes agent (<id>@agent.mail) : des adresses de dépôt pour du courrier de machine,
  // relevées ensuite sur un poste. `undefined` = pas encore su, `null` = injoignable.
  const [ag, setAg] = useState(undefined);
  const [agMsg, setAgMsg] = useState('');
  const [agLabel, setAgLabel] = useState('');
  const [agCle, setAgCle] = useState('');   // rendue UNE fois par le serveur
  const [copie, setCopie] = useState('');
  const loadAgent = () => api.get('/agent-mail').then(setAg).catch(() => setAg(null));
  function copier(t) { navigator.clipboard?.writeText(t); setCopie(t); setTimeout(() => setCopie(''), 1200); }
  async function ouvrirBoite() {
    setAgMsg('');
    try { await api.post('/agent-mail', { label: agLabel.trim() }); setAgLabel(''); loadAgent(); }
    catch (e) { setAgMsg(e.message); }
  }
  async function renommerBoite(b) {
    const nom = window.prompt(tr("Nom de la boîte agent :"), b.label || '');
    if (nom == null) return;
    try { await api.patch(`/agent-mail/${b.id}`, { label: nom }); loadAgent(); } catch (e) { setAgMsg(e.message); }
  }
  async function basculerBoite(b) {
    try { await api.patch(`/agent-mail/${b.id}`, { active: !b.active }); loadAgent(); } catch (e) { setAgMsg(e.message); }
  }
  async function fermerBoite(b) {
    // Le courrier part avec la boîte : on le DIT avant, pas après.
    if (!window.confirm(tr("Fermer {adressePublique} ?\n\nLes {recus} message(s) qu'elle contient seront supprimés, définitivement.", { adressePublique: b.adressePublique, recus: b.recus }))) return;
    try { await api.del(`/agent-mail/${b.id}`); loadAgent(); } catch (e) { setAgMsg(e.message); }
  }
  async function genererCle() {
    setAgMsg('');
    try { const r = await api.post('/agent-mail/cle'); setAgCle(r.cle); loadAgent(); }
    catch (e) { setAgMsg(e.message); }
  }
  async function revoquerCle() {
    if (!window.confirm(tr("Révoquer la clé ? Le programme installé sur le poste cessera de relever le courrier."))) return;
    setAgCle('');
    try { await api.del('/agent-mail/cle'); loadAgent(); } catch (e) { setAgMsg(e.message); }
  }

  async function toggleFp(u) {
    setFps((p) => ({ ...p, [u.id]: p[u.id] ? undefined : '…' }));
    if (!fps[u.id]) { const fp = await keyFingerprint(u.publicKey); setFps((p) => ({ ...p, [u.id]: fp })); }
  }

  useEffect(() => {
    const qs = query ? `?q=${encodeURIComponent(query)}` : '';
    api.get(`/users${qs}`).then((r) => setUsers(r.users));
  }, [query]);

  async function addContact(u) {
    await api.post('/contacts', { name: u.displayName, email: u.email, company: u.department || '' });
    setAdded((a) => ({ ...a, [u.id]: true }));
  }

  return (
    <div className="pane">
      <div className="pane-head"><h2>{tr("Annuaire de l'équipe")}</h2><span className="meta">{tr("{v1}{length} membre(s)", { v1: user?.orgName ? user.orgName + ' · ' : '', length: users.length })}</span></div>

      <MonEntreprise onChange={() => { refreshUser(); loadInvites(); loadOrgMail(); }} />

      {invites.received.length > 0 && (
        <div className="card" style={{ padding: 14, marginBottom: 14 }}>
          <h3 style={{ margin: '0 0 8px', fontSize: 14 }}>{tr("Invitations reçues")}</h3>
          {invites.received.map((i) => (
            <div key={i.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0', borderTop: '1px solid var(--border, #2a2e42)' }}>
              <div style={{ flex: 1 }}>{tr("Rejoindre <1>{orgName}</1>{v2}", { orgName: i.orgName, v2: i.inviter ? tr(" — invité par {name}", { name: i.inviter.name }) : '' }, [<b />])}</div>
              <button className="btn" style={{ padding: '6px 12px', fontSize: 12.5 }} onClick={() => acceptInvite(i.id)}>{tr("Accepter")}</button>
              <button className="btn subtle" style={{ padding: '6px 12px', fontSize: 12.5 }} onClick={() => declineInvite(i.id)}>{tr("Refuser")}</button>
            </div>
          ))}
        </div>
      )}

      {invites.canInvite && (
        <div className="card" style={{ padding: 14, marginBottom: 14 }}>
          <h3 style={{ margin: '0 0 8px', fontSize: 14 }}>{tr("Inviter un membre{v1}", { v1: user?.orgName ? tr(" dans {orgName}", { orgName: user.orgName }) : '' })}</h3>
          <form onSubmit={sendInvite} style={{ display: 'flex', gap: 8 }}>
            <input value={inviteEmail} onChange={(e) => setInviteEmail(e.target.value)} placeholder="prenom@crymios.mail" style={{ flex: 1 }} />
            <button className="btn" disabled={!inviteEmail.trim()}>{tr("Inviter")}</button>
          </form>
          {inviteMsg && <div style={{ fontSize: 12.5, marginTop: 6, color: 'var(--muted)' }}>{inviteMsg}</div>}
          {invites.sent.filter((i) => i.status === 'pending').length > 0 && (
            <div style={{ marginTop: 10 }}>
              <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 4 }}>{tr("En attente")}</div>
              {invites.sent.filter((i) => i.status === 'pending').map((i) => (
                <div key={i.id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, padding: '3px 0' }}>
                  <span style={{ flex: 1 }}>{i.inviteeEmail}</span>
                  <button className="btn subtle" style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => revokeInvite(i.id)}>{tr("Annuler")}</button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {orgMail?.org && orgMail.canManage && (
        <div className="card" style={{ padding: 14, marginBottom: 14 }}>
          <h3 style={{ margin: '0 0 4px', fontSize: 14 }}>{tr("Adresses e-mail pro de l'équipe")}</h3>
          <div style={{ fontSize: 12.5, color: 'var(--muted)', marginBottom: 10 }}>{tr("Donne à chaque membre une adresse <1>prenom@…</1> au domaine de l'organisation. Ces adresses servent entre comptes Crymios : elles ne reçoivent pas de courrier d'Internet (Gmail, Outlook…).", null, [<b />])}</div>
          {orgMail.enabled && (
            <>
              <div style={{ marginBottom: 8 }}>{tr("Domaine actif : <1>@{domain}</1>", { domain: orgMail.domain }, [<b />])}
                <button className="btn subtle" style={{ marginLeft: 8, padding: '4px 10px', fontSize: 12 }} onClick={disableDomain}>{tr("Désactiver")}</button>
                {!changer && orgMail.demande?.statut !== 'en_attente' && <button className="btn subtle" style={{ marginLeft: 6, padding: '4px 10px', fontSize: 12 }} onClick={() => setChanger(true)}>{tr("Changer de domaine")}</button>}</div>
              {(orgMail.members || []).map((m) => (
                <div key={m.id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, padding: '4px 0' }}>
                  <span style={{ flex: 1 }}>{m.name} — <b>{m.proEmail || '(aucune)'}</b></span>
                  <button className="btn subtle" style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => reprovision(m)}>{tr("Modifier")}</button>
                </div>
              ))}
            </>
          )}
          {orgMail.demande?.statut === 'en_attente' ? (
            <div style={{ fontSize: 13, marginTop: orgMail.enabled ? 10 : 0 }}>
              {tr("Demande de <1>@{domain}</1> en attente d’un administrateur.", { domain: orgMail.demande.domain }, [<b />])}
              <button className="btn subtle" style={{ marginLeft: 8, padding: '4px 10px', fontSize: 12 }} onClick={cancelRequest}>{tr("Annuler la demande")}</button>
            </div>
          ) : (!orgMail.enabled || changer) && (
            <form onSubmit={saveDomain} style={{ display: 'grid', gap: 8, marginTop: orgMail.enabled ? 10 : 0 }}>
              {orgMail.demande?.statut === 'refusee' && (
                <div style={{ fontSize: 12.5, color: 'var(--danger)' }}>{tr("Demande de @{domain} refusée{v2}", { domain: orgMail.demande.domain, v2: orgMail.demande.reponse ? tr(" : « {reponse} »", { reponse: orgMail.demande.reponse }) : '.' })}</div>
              )}
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <input value={domainInput} onChange={(e) => setDomainInput(e.target.value)} placeholder={tr("acme")} style={{ flex: 1 }} />
                <span style={{ opacity: 0.7 }}>.mail</span>
              </div>
              <input value={motifInput} onChange={(e) => setMotifInput(e.target.value.slice(0, 500))} placeholder={tr("À quoi correspond ce nom ? (votre entreprise, votre association…)")} />
              <div style={{ display: 'flex', gap: 8 }}>
                <button className="btn" disabled={!domainInput.trim() || motifInput.trim().length < 10}>{tr("Demander ce domaine")}</button>
                {changer && <button type="button" className="btn subtle" onClick={() => setChanger(false)}>{tr("Annuler")}</button>}
              </div>
              <div style={{ fontSize: 12, color: 'var(--muted)' }}>{tr("Un administrateur du serveur valide chaque domaine, pour éviter qu’un nom en imite un autre.")}</div>
            </form>
          )}
          {omMsg && <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 6 }}>{omMsg}</div>}
        </div>
      )}
      {orgMail?.org && !orgMail.canManage && orgMail.proEmail && (
        <div className="card" style={{ padding: 12, marginBottom: 14, fontSize: 13 }}>{tr("Votre adresse pro : <1>{proEmail}</1>", { proEmail: orgMail.proEmail }, [<b />])}</div>
      )}

      {ag?.org && (
        <div className="card" style={{ padding: 14, marginBottom: 14 }}>
          <h3 style={{ margin: '0 0 4px', fontSize: 14, display: 'flex', alignItems: 'center', gap: 7 }}>
            <Icon name="inbox" size={16} /> {tr("Boîtes agent")}
          </h3>
          <div style={{ fontSize: 12.5, color: 'var(--muted)', marginBottom: 10 }}>
            {tr("Des adresses de dépôt pour du courrier de machine — alertes GitHub, accusés, dossiers clients mis de côté. Donnez l’adresse publique, le courrier arrive ici, et un petit programme le recopie sur un ordinateur. {length}/{max} ouverte(s).", { length: ag.boites.length, max: ag.max })}
          </div>

          {ag.boites.length === 0 && (
            <div className="empty" style={{ padding: 16, marginBottom: 10 }}>{tr("Aucune boîte agent pour l’instant.")}</div>
          )}
          {ag.boites.map((b) => (
            <div key={b.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 0', borderTop: '1px solid var(--border, #2a2e42)', opacity: b.active ? 1 : 0.55 }}>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontFamily: 'ui-monospace, Menlo, Consolas, monospace', fontSize: 12.5, wordBreak: 'break-all' }}>{b.adressePublique}</div>
                <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                  {tr("{v1} · {recus} message(s){v3}", { v1: b.label || tr("sans nom"), recus: b.recus, v3: b.active ? '' : tr(" · désactivée") })}
                </div>
              </div>
              <button className="icon-btn" title={tr("Copier l’adresse")} onClick={() => copier(b.adressePublique)}>
                {copie === b.adressePublique ? <Icon name="check" size={15} /> : <Icon name="draft" size={15} />}
              </button>
              {ag.canManage && <>
                <button className="btn subtle" style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => renommerBoite(b)}>{tr("Renommer")}</button>
                <button className="btn subtle" style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => basculerBoite(b)}>{b.active ? tr("Désactiver") : tr("Réactiver")}</button>
                <button className="icon-btn" title={tr("Fermer la boîte")} onClick={() => fermerBoite(b)}><Icon name="trash" size={15} /></button>
              </>}
            </div>
          ))}

          {ag.canManage && (
            <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
              <input value={agLabel} onChange={(e) => setAgLabel(e.target.value)} placeholder={tr("Nom (ex. Alertes GitHub, Client Durand…)")} style={{ flex: 1 }} />
              <button className="btn" disabled={ag.boites.length >= ag.max} onClick={ouvrirBoite}><Icon name="plus" size={16} /> {tr("Ouvrir une boîte")}</button>
            </div>
          )}

          {ag.canManage && (
            <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--border, #2a2e42)' }}>
              <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 4 }}>{tr("Relever ce courrier sur un ordinateur")}</div>
              <div style={{ fontSize: 12.5, color: 'var(--muted)', marginBottom: 8 }}>
                {ag.cle?.posee
                  ? <>{tr("Une clé de collecte est en place")}{ag.cle.lastSeen ? <> {tr("· dernière relève le {v1}", { v1: new Date(ag.cle.lastSeen.replace(' ', 'T') + 'Z').toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' }) })}</> : <> {tr("· jamais utilisée")}</>}.</>
                  : <>{tr("Aucune clé de collecte : le programme ne peut rien relever pour l’instant.")}</>}
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button className="btn subtle" style={{ padding: '5px 11px', fontSize: 12.5 }} onClick={genererCle}>{ag.cle?.posee ? tr("Remplacer la clé") : tr("Générer une clé")}</button>
                {ag.cle?.posee && <button className="btn subtle" style={{ padding: '5px 11px', fontSize: 12.5 }} onClick={revoquerCle}>{tr("Révoquer")}</button>}
                <a className="btn subtle" style={{ padding: '5px 11px', fontSize: 12.5, textDecoration: 'none' }} href="/api/agent-mail/programme">{tr("Télécharger le programme")}</a>
              </div>
              {agCle && (
                <div style={{ marginTop: 10 }}>
                  {/* Affichée UNE seule fois : le serveur n'en garde que le haché. */}
                  <div style={{ fontSize: 12.5, color: 'var(--muted)', marginBottom: 4 }}>{tr("Copiez-la maintenant — elle ne sera plus jamais affichée.")}</div>
                  <div className="secret-box" style={{ fontSize: 12.5, wordBreak: 'break-all' }}>{agCle}</div>
                  <div className="secret-box" style={{ fontSize: 12, marginTop: 6, wordBreak: 'break-all' }}>
                    node comet-agent-mail.mjs --server {window.location.origin} --key {agCle} --once
                  </div>
                  <button className="btn subtle" style={{ padding: '4px 10px', fontSize: 12, marginTop: 6 }}
                    onClick={() => copier(`node comet-agent-mail.mjs --server ${window.location.origin} --key ${agCle} --once`)}>
                    {copie.startsWith('node ') ? tr("Commande copiée") : tr("Copier la commande")}
                  </button>
                </div>
              )}
              <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 10 }}>
                {tr("Ce courrier arrive <1>en clair</1> du réseau : il n’est pas chiffré de bout en bout, et le programme qui le relève l’écrit en clair sur le poste.", null, [<b />])}
              </div>
            </div>
          )}
          {agMsg && <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 8 }}>{agMsg}</div>}
        </div>
      )}

      {!user?.orgId && invites.received.length === 0 && (
        <div className="empty" style={{ marginBottom: 14 }}>{tr("Vous n'appartenez à aucune organisation. Pour en rejoindre une, demandez à son responsable de vous inviter avec votre adresse {v1} ; ou créez la vôtre ci-dessus.", { v1: user?.email || '@crymios.mail' })}</div>
      )}

      {users.length === 0 && <div className="empty">{tr("Aucun membre{v1}.", { v1: query ? tr(" pour cette recherche") : '' })}</div>}
      <div className="contact-grid">
        {users.map((u) => (
          <div key={u.id} className="card contact">
            <Avatar name={u.displayName} color={u.avatarColor} size={46} presence={u.presence} />
            <div className="info">
              <div className="cn">{u.displayName}</div>
              {u.jobTitle && <div className="cc">{u.jobTitle}</div>}
              {u.department && <div className="cc">{u.department}</div>}
              <div className="ce">{u.email}</div>
              <div style={{ fontSize: 11.5, marginTop: 2, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 5 }}>
                {onlineIds?.has(u.id)
                  ? <><span style={{ width: 7, height: 7, borderRadius: '50%', background: '#16a34a' }} /> {tr("En ligne · {v1}", { v1: PRESENCE[u.presence]?.label || tr("Disponible") })}</>
                  : <span style={{ color: 'var(--muted)' }}>{tr("Hors ligne")}</span>}
              </div>
              <div className="acts">
                <button className="btn subtle" style={{ padding: '6px 11px', fontSize: 12.5 }} onClick={() => openCompose({ to: [u.email] })}><Icon name="send" size={14} /> {tr("Écrire")}</button>
                <button className="icon-btn" title={tr("Ajouter aux contacts")} onClick={() => addContact(u)} disabled={added[u.id]}>
                  {added[u.id] ? <Icon name="check" size={16} /> : <Icon name="plus" size={16} />}
                </button>
                {u.publicKey && <button className="icon-btn" title={tr("Empreinte de sécurité")} onClick={() => toggleFp(u)}><Icon name="badge" size={16} /></button>}
              </div>
              {fps[u.id] && <div className="secret-box" style={{ fontSize: 12.5, letterSpacing: 0, marginTop: 8 }}>{fps[u.id]}</div>}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
