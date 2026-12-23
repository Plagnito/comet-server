import 'dotenv/config';
import express from 'express';
import './util/express-async.js';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { securityHeaders } from './security-headers.js';
import { serveClient } from './services/client-files.js';
import { requestHost } from './util/proxy.js';

import { TRUST_PROXY } from './config.js'; // valide les secrets et les proxys au démarrage
import { errorHandler } from './util/errors.js';
import { purgeExpired, compacterJournalMail } from './db.js'; // initialise la base + le seed
import { startUpdater, localCommit } from './services/updater.js';
import { startReminderScheduler } from './services/reminders.js';
import { attachWebSocket } from './ws.js';
import authRoutes from './routes/auth.js';
import { configurationIce, demandeAutorisee } from './services/ice.js';
import userRoutes from './routes/users.js';
import mailRoutes from './routes/mail.js';
import mailAiRoutes from './routes/mail-ai.js';
import calendarRoutes from './routes/calendar.js';
import pushRoutes from './routes/push.js';
import contactRoutes from './routes/contacts.js';
import taskRoutes from './routes/tasks.js';
import noteRoutes from './routes/notes.js';
import aliasRoutes from './routes/aliases.js';
import boardRoutes from './routes/board.js';
import templateRoutes from './routes/templates.js';
import groupRoutes from './routes/groups.js';
import vaultRoutes from './routes/vault.js';
import attachmentRoutes, { sweepLargeTransfers } from './routes/attachments.js';
import { maintenirVolumes, libererTransfertsMorts } from './services/attachment-storage.js';
import fichierRoutes from './routes/fichiers.js';
import { balayerFichiers } from './services/fichiers.js';
import adminRoutes from './routes/admin.js';
import { compterRequetes } from './services/activite.js';
import { suivreServeur } from './services/trafic.js';
import chatRoutes from './routes/chat.js';
import pipelineRoutes from './routes/pipelines.js';
import connectorRoutes from './routes/connector.js';
import extensionRoutes from './routes/extension.js';
import downloadRoutes from './routes/download.js';
import accountRoutes from './routes/accounts.js';
import roomRoutes from './routes/rooms.js';
import ruleRoutes from './routes/rules.js';
import sharedRoutes from './routes/shared.js';
import assistantRoutes from './routes/assistant.js';
import appConfigRoutes from './routes/appconfig.js';
import confRoutes from './routes/conf.js';
import gestionRoutes from './routes/gestion.js';
import appareilRoutes from './routes/appareils.js';
import boxRoutes from './routes/box.js';
import depotRoutes, { relaisBox } from './routes/depot.js';
import boxFichiersRoutes from './routes/box-fichiers.js';
import clesPqRoutes from './routes/cles-pq.js';
import { depotActif, purgerDepot } from './services/depot.js';
import inviteRoutes from './routes/invites.js';
import orgMailRoutes from './routes/orgmail.js';
import entreprisesRoutes from './routes/entreprises.js';
import demenagementRoutes from './routes/demenagement.js';
import { startMailSync } from './services/mailbridge.js';
import { startOutboxSender } from './services/outbox.js';
import { startScheduledSender } from './services/scheduled.js';
import { startSnoozeWaker } from './services/snooze.js';
import { startRetentionSweeper } from './services/categories.js';
import categoryRoutes from './routes/categories.js';
import conservationRoutes from './routes/conservation.js';
import archiveRoutes from './routes/archive.js';
import { demarrerConservation } from './services/conservation.js';
import { demarrerPurge } from './services/remisedirecte.js';
import { demarrerAnnonceLocale } from './services/annonce-locale.js';
import federationRoutes, { wellKnown, entreServeurs } from './routes/federation.js';
import { servirAssetLinks } from './services/app-android.js';
import { demarrerFile as demarrerFileFederation } from './federation/service.js';
import { demarrerAvis as demarrerAvisFichiers } from './federation/fichiers.js';
import { demarrerAgenda } from './federation/agenda.js';
import transparenceRoutes from './routes/transparence.js';
import { redirectionNom } from './middleware/redirection-nom.js';
import { adressesPubliques } from './util/adresse-publique.js';

// Un état potentiellement corrompu ne doit plus traiter de requêtes. Le
// superviseur (Docker restart / systemd) prend en charge le redémarrage.
const fatal = (kind) => (error) => { console.error(`[${kind}]`, error); process.exit(1); };
process.on('uncaughtException', fatal('uncaughtException'));
process.on('unhandledRejection', fatal('unhandledRejection'));

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 4800;
const HOST = process.env.HOST || '0.0.0.0';

const app = express();
// Défaut : aucun proxy. Seules les IP/CIDR explicitement configurées sont fiables.
app.set('trust proxy', TRUST_PROXY);
// Les pages demandées sous l'ancien nom (comet.plagnito.com) vont vers l'adresse principale ;
// inactif sans COMET_REDIRIGER_DEPUIS. Jamais l'API, ni l'application de bureau.
app.use(redirectionNom);

// ── En-têtes de sécurité (helmet) ───────────────────────────────────────────
// Scripts légitimes autorisés par nonce ; styles React et popups OAuth préservés.
app.use(securityHeaders());

// ── Fédération entre serveurs Comet ─────────────────────────────────────────
// Avant CORS et avant express.json : l'identité publique se lit de partout, et les
// requêtes entre serveurs sont signées sur leur corps BRUT (cf. routes/federation.js).
app.get('/.well-known/comet', wellKnown);
// L'app Android est liée à ce domaine (passkeys) : public, sans redirection ni session.
app.get('/.well-known/assetlinks.json', servirAssetLinks);
app.use('/api/federation/v1', entreServeurs);

// ── CORS restreint à une liste blanche d'origines ───────────────────────────
// Le front est servi en same-origin (donc non concerné) et l'app de bureau charge
// la même origine ; l'extension passe par host_permissions (hors CORS). On
// n'autorise donc que les origines légitimes connues + le dev local.
const stripSlash = (s) => String(s || '').replace(/\/+$/, '');
const allowedOrigins = new Set(
  [
    process.env.COMET_BASE_URL,
    // COMET_AUTRES_ADRESSES : un ancien nom du même serveur y compris.
    ...adressesPubliques(),
    ...String(process.env.COMET_ALLOWED_ORIGINS || '')
      .split(',')
      .map((s) => s.trim()),
    'http://localhost:4800',
    'http://127.0.0.1:4800',
    'http://localhost:5173',
    'http://127.0.0.1:5173',
  ]
    .filter(Boolean)
    .map(stripSlash),
);
// MÊME ORIGINE, toujours admise : le navigateur envoie un en-tête Origin y compris pour
// les scripts et feuilles de style de la page que CE serveur vient de servir (modules
// ES, attribut crossorigin) et pour ses POST. Sans cette règle, un serveur dont l'adresse
// n'est pas dans la liste (COMET_BASE_URL oublié, autre port, autre nom) rend une page
// BLANCHE. Comparer à l'en-tête Host est sûr : une page d'un autre site qui nous écrit
// porte SON origine, pas la nôtre, et un navigateur ne la laisse pas falsifier.
const memeOrigine = (origin, req) => {
  try { return new URL(origin).host.toLowerCase() === requestHost(req); } catch { return false; }
};
app.use(
  cors((req, cb) => {
    const origin = req.headers.origin;
    // Pas d'en-tête Origin = same-origin, app native, outils CLI, serveur-à-serveur.
    if (!origin || memeOrigine(origin, req) || allowedOrigins.has(stripSlash(origin))) {
      return cb(null, { origin: true, credentials: true });
    }
    return cb(new Error('Origine non autorisée par CORS'));
  }),
);

// Compte les requêtes reçues par famille (Administration → Activité du serveur).
app.use(compterRequetes);
app.use(express.json({ limit: '2mb' }));

// ── Limitation de débit (anti-DoS / anti-brute-force) ───────────────────────
// Limiteur global d'API : généreux pour ne pas gêner le polling légitime, mais
// plafonne les flots abusifs depuis une même IP.
const apiLimiter = rateLimit({
  windowMs: 60_000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Trop de requêtes, réessayez dans un instant.' },
});
app.use('/api/', apiLimiter);

// Limiteur strict sur l'authentification (login / inscription / 2FA) : anti
// brute-force. skipSuccessfulRequests : seules les tentatives échouées comptent.
const authLimiter = rateLimit({
  windowMs: 15 * 60_000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { error: 'Trop de tentatives. Réessayez plus tard.' },
});
app.use(['/api/auth/login', '/api/auth/register', '/api/auth/2fa/verify', '/api/auth/2fa/setup', '/api/auth/2fa/enable',
  '/api/auth/2fa/disable', '/api/auth/reset-password', '/api/auth/set-password', '/api/auth/keys',
  '/api/auth/kdf-upgrade'], authLimiter);

// Limiteur dédié sur l'échange de code d'appairage d'extension : empêche tout
// brute-force du code (en plus de son entropie 128 bits et de son expiration).
const redeemLimiter = rateLimit({
  windowMs: 10 * 60_000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Trop de tentatives d'appairage. Réessayez plus tard.", code: 'too_many_requests' },
});
app.use('/api/extension/redeem', redeemLimiter);

app.get('/api/health', (req, res) => res.json({ ok: true, app: 'comet', time: new Date().toISOString() }));

// Version déployée (commit git) — pour la mise à jour auto côté client
const COMMIT = localCommit() || 'dev';
app.get('/api/version', (req, res) => res.json({ commit: COMMIT }));

// Config ICE pour le P2P (WebRTC). Aucun serveur tiers par défaut ; le relais TURN n'est
// donné qu'aux sessions valides (services/ice.js).
app.get('/api/rtc-config', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(configurationIce({ turn: demandeAutorisee(req) }));
});

app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/mail', mailRoutes);
app.use('/api/mail-ia', mailAiRoutes);
app.use('/api/calendar', calendarRoutes);
app.use('/api/push', pushRoutes);
app.use('/api/contacts', contactRoutes);
app.use('/api/tasks', taskRoutes);
app.use('/api/notes', noteRoutes);
app.use('/api/aliases', aliasRoutes);
app.use('/api/board', boardRoutes);
app.use('/api/vault', vaultRoutes);
app.use('/api/attachments', attachmentRoutes);
app.use('/api/fichiers', fichierRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/pipelines', pipelineRoutes);
app.use('/api/connector', connectorRoutes);
app.use('/api/extension', extensionRoutes);
app.use('/api/download', downloadRoutes);
app.use('/api/accounts', accountRoutes);
app.use('/api/rooms', roomRoutes);
app.use('/api/rules', ruleRoutes);
app.use('/api/categories', categoryRoutes);
app.use('/api/conservation', conservationRoutes);
app.use('/api/archive', archiveRoutes);
app.use('/api/shared', sharedRoutes);
app.use('/api/assistant', assistantRoutes);
app.use('/api/app-config', appConfigRoutes);
app.use('/api/conf', confRoutes);
app.use('/api/gestion', gestionRoutes);
app.use('/api/appareils', appareilRoutes);
// Relais de dépôt d'une box (étape 3) : AVANT /api/box, dont le routeur exige une session.
if (depotActif()) app.use('/api/box/relais', relaisBox);
// Fichiers partagés depuis la box : AVANT /api/box (le lien public se lit sans session).
app.use('/api/box/fichiers', boxFichiersRoutes);
// Post-quantique, étape 2 : l'appareil ré-enveloppe ses propres clés en X-Wing (docs/post-quantique.md).
app.use('/api/cles-pq', clesPqRoutes);
app.use('/api/box', boxRoutes);
// Dépôt opaque (box maison, étape 3) : désactivé par défaut, en attente de contre-expertise
// (recherche ECLIPSE-16). Sans le drapeau, ces adresses n'existent pas.
if (depotActif()) {
  app.use('/api/depot/v1', depotRoutes);
  setInterval(() => { try { purgerDepot(); } catch (e) { console.error('dépôt : purge', e.message); } }, 60 * 60_000).unref();
}
app.use('/api/invites', inviteRoutes);
app.use('/api/org-mail', orgMailRoutes);
app.use('/api/entreprises', entreprisesRoutes);
app.use('/api/demenagement', demenagementRoutes);
app.use('/api/templates', templateRoutes);
app.use('/api/groups', groupRoutes);
app.use('/api/federation', federationRoutes);
// Journal de transparence des clés (C2) : tête, entrées et preuves publiques, cf. routes/transparence.js.
app.use('/api/transparence', transparenceRoutes);

// Sert le front compilé en production (client/dist)
const clientDist = join(__dirname, '..', '..', 'client', 'dist');
serveClient(app, clientDist);

app.use(errorHandler);

export { app };

// Démarre les tâches de fond + l'écoute UNIQUEMENT en exécution directe
// (`node src/server.js`). À l'import (tests via supertest), on n'ouvre ni port
// ni planificateurs : seul l'objet `app` est exposé.
const isMain = (() => {
  try { return import.meta.url === pathToFileURL(process.argv[1] || '').href; }
  catch { return false; }
})();

if (isMain) {
  // Purge périodique (messages éphémères, codes/jetons d'extension)
  // Une minuterie qui échoue (disque plein, base occupée) se rejoue ; elle n'arrête pas le serveur.
  const sansArret = (nom, faire) => () => { try { faire(); } catch (e) { console.error(`[${nom}]`, e.message); } };
  const purger = sansArret('purge', purgeExpired);
  purger();
  setInterval(purger, 60_000);

  // Rétention des transferts volumineux (web-seed) : purge les fichiers expirés
  sweepLargeTransfers();
  setInterval(sweepLargeTransfers, 5 * 60_000);

  // Téléversements coupés par un arrêt du serveur : rendre leur place, dès le démarrage puis après.
  const liberer = () => { try { libererTransfertsMorts(); } catch (e) { console.error('[volumes]', e.message); } };
  liberer();
  setInterval(liberer, 10 * 60_000).unref();

  // Volumes de stockage : effacements laissés en attente par un disque absent, puis
  // déplacement vers les disques lents de ce qu'on n'a pas lu depuis longtemps.
  setInterval(() => { maintenirVolumes().catch((e) => console.error('[volumes]', e.message)); }, 6 * 60 * 60_000).unref();

  // Espace de fichiers : corbeille trop ancienne, envois jamais terminés, comptes effacés.
  setInterval(() => { try { balayerFichiers(); } catch (e) { console.error('[fichiers]', e.message); } }, 60 * 60_000).unref();

  // Journal de synchronisation du courrier : ne garder que le dernier changement par
  // élément. Sans cette compaction, `mail_changes` grossit à chaque lecture, chaque
  // étoile et chaque déplacement — indéfiniment, et sans que rien ne le signale.
  // Sûr pour les clients en retard : seuls les états intermédiaires disparaissent,
  // jamais le dernier connu (voir compacterJournalMail et test/mail-sync.test.js).
  const compacter = sansArret('journal', compacterJournalMail);
  compacter();
  setInterval(compacter, 6 * 60 * 60_000);

  // Mise à jour automatique depuis GitHub (no-op sans AUTO_UPDATE=1 + GITHUB_TOKEN)
  startUpdater();
  // Rappels d'événements (vérifie toutes les 30 s ; fonctionne sans l'outil/connecteur)
  startReminderScheduler();
  // Remise directe : balayage horaire. Il ne sert qu'aux ABANDONS (appareil jamais
  // revenu) — le cas courant est traité immédiatement, à l'accusé de réception.
  demarrerPurge();
  // Synchronisation des comptes mail externes (IMAP) en arrière-plan
  startMailSync();
  // Drain de la file d'envoi SMTP (outbox) : envoi en arrière-plan, transport poolé
  startOutboxSender();
  // Envoi des messages programmés à l'heure dite
  startScheduledSender();
  // Réveil des messages reportés (snooze)
  startSnoozeWaker();
  // Conservation des catégories de courrier (suppression / déplacement après N jours)
  startRetentionSweeper();
  demarrerConservation();
  // File d'envoi vers les autres serveurs Comet (no-op sans COMET_DOMAINE)
  demarrerFileFederation();
  demarrerAvisFichiers();
  demarrerAgenda();

  const server = app.listen(PORT, HOST, () => {
    console.log(`✦ Crymios → http://${HOST}:${PORT}`);
  });
  suivreServeur(server); // octets reçus et envoyés, pour l'administration (services/trafic.js)
  attachWebSocket(server); // temps réel + signaling P2P sur /ws
  // Annonce sur le réseau local (_crymios._tcp), seulement si COMET_ANNONCE_LOCALE=1.
  demarrerAnnonceLocale({ port: PORT, host: HOST });
}
