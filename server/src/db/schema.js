// Schéma initial de la base (tables, index, déclencheurs de départ). Exécuté par db.js
// AVANT les migrations (db/migrations.js), qui supposent ces tables présentes.

export function creerSchema(db) {

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    email           TEXT UNIQUE NOT NULL,
    display_name    TEXT NOT NULL,
    password_hash   TEXT NOT NULL,
    avatar_color    TEXT NOT NULL DEFAULT '#4f46e5',
    is_system       INTEGER NOT NULL DEFAULT 0,
    public_key      TEXT,
    enc_private_key TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS messages (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id    TEXT NOT NULL,
    sender_id    INTEGER NOT NULL REFERENCES users(id),
    subject      TEXT NOT NULL DEFAULT '',
    body         TEXT NOT NULL DEFAULT '',
    in_reply_to  INTEGER REFERENCES messages(id),
    is_sent      INTEGER NOT NULL DEFAULT 1,
    is_encrypted INTEGER NOT NULL DEFAULT 0,
    ciphertext   TEXT,
    iv           TEXT,
    expires_at      TEXT,
    burn_after_read INTEGER NOT NULL DEFAULT 0,
    sent_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS recipients (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id),
    kind       TEXT NOT NULL DEFAULT 'to'
  );

  CREATE TABLE IF NOT EXISTS mail_items (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id),
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    folder     TEXT NOT NULL DEFAULT 'inbox',
    is_read    INTEGER NOT NULL DEFAULT 0,
    is_starred INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Clé symétrique du message, chiffrée pour chaque lecteur avec SA clé publique (E2EE)
  CREATE TABLE IF NOT EXISTS message_keys (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id),
    enc_key    TEXT NOT NULL,
    UNIQUE(message_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS templates (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    subject    TEXT NOT NULL DEFAULT '',
    body       TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS groups (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    group_email TEXT UNIQUE NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS group_members (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id  INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    member_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    UNIQUE(group_id, member_id)
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    user_agent TEXT NOT NULL DEFAULT '',
    ip         TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS aliases (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    alias_email TEXT UNIQUE NOT NULL,
    label       TEXT NOT NULL DEFAULT '',
    active      INTEGER NOT NULL DEFAULT 1,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Repli serveur des pièces jointes quand le destinataire est hors ligne.
  -- Le serveur ne stocke que du chiffré opaque (la clé reste dans le message E2EE).
  CREATE TABLE IF NOT EXISTS attachments (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    transfer_id  TEXT NOT NULL,
    recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    filename     TEXT NOT NULL DEFAULT '',
    mimetype     TEXT NOT NULL DEFAULT 'application/octet-stream',
    size         INTEGER NOT NULL DEFAULT 0,
    iv           TEXT NOT NULL,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(transfer_id, recipient_id)
  );

  CREATE TABLE IF NOT EXISTS vault_entries (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ciphertext TEXT NOT NULL,
    iv         TEXT NOT NULL,
    enc_key    TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Messagerie d'équipe (chat). Chiffré : clé de canal AES enveloppée par membre ;
  -- messages = ciphertext opaque pour le serveur.
  CREATE TABLE IF NOT EXISTS channels (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    created_by  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS channel_members (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    enc_key    TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(channel_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS chat_messages (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    sender_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ciphertext TEXT NOT NULL,
    iv         TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_chat_channel ON chat_messages(channel_id, id);

  -- Boîtes aux lettres partagées : la « boîte » est un compte users (is_box=1) sans
  -- mot de passe ; sa clé privée (enc_private_key) est chiffrée sous la clé de boîte AES.
  -- Cette table distribue la clé de boîte, enveloppée (RSA) pour chaque membre.
  CREATE TABLE IF NOT EXISTS shared_mailbox_members (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    box_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    enc_key    TEXT NOT NULL,                          -- clé de boîte enveloppée pour ce membre
    role       TEXT NOT NULL DEFAULT 'member',         -- 'owner' | 'member'
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(box_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_shared_members ON shared_mailbox_members(user_id);

  -- « Compte de reçu » : règles de routage d'une boîte partagée. Le serveur ne voit
  -- que l'expéditeur (métadonnée) → il ASSIGNE le message entrant à un membre cible
  -- (qui lit dans la boîte via la clé de boîte). 100% E2EE : aucun contenu déchiffré.
  CREATE TABLE IF NOT EXISTS box_routes (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    box_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    match_from  TEXT NOT NULL,                          -- email exact, « @domaine », ou « * » (tout)
    assignee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    enabled     INTEGER NOT NULL DEFAULT 1,
    sort        INTEGER NOT NULL DEFAULT 0,             -- ordre d'évaluation (1ère règle qui matche gagne)
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_box_routes ON box_routes(box_id, sort, id);

  CREATE TABLE IF NOT EXISTS events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title       TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    location    TEXT NOT NULL DEFAULT '',
    starts_at   TEXT NOT NULL,
    ends_at     TEXT NOT NULL,
    all_day     INTEGER NOT NULL DEFAULT 0,
    color       TEXT NOT NULL DEFAULT '#4f46e5',
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Salles de réunion (ressources réservables, gérées par un admin)
  CREATE TABLE IF NOT EXISTS rooms (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,
    location   TEXT NOT NULL DEFAULT '',
    capacity   INTEGER NOT NULL DEFAULT 0,
    color      TEXT NOT NULL DEFAULT '#0d9488',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Exceptions par occurrence (récurrence) : annuler/modifier une seule répétition.
  CREATE TABLE IF NOT EXISTS event_exceptions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id    INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    occ_date    TEXT NOT NULL,            -- date d'origine de l'occurrence ciblée (YYYY-MM-DD)
    cancelled   INTEGER NOT NULL DEFAULT 0,
    title       TEXT, description TEXT, location TEXT,
    starts_at   TEXT, ends_at TEXT, color TEXT,
    UNIQUE(event_id, occ_date)
  );

  CREATE TABLE IF NOT EXISTS event_invites (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status   TEXT NOT NULL DEFAULT 'pending',
    UNIQUE(event_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS contacts (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    email      TEXT NOT NULL DEFAULT '',
    phone      TEXT NOT NULL DEFAULT '',
    company    TEXT NOT NULL DEFAULT '',
    notes      TEXT NOT NULL DEFAULT '',
    favorite   INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title      TEXT NOT NULL,
    notes      TEXT NOT NULL DEFAULT '',
    due_at     TEXT,
    completed  INTEGER NOT NULL DEFAULT 0,
    priority   INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS board_cards (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title      TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'todo',
    sort       INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS notes (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title      TEXT NOT NULL DEFAULT '',
    body       TEXT NOT NULL DEFAULT '',
    color      TEXT NOT NULL DEFAULT '#fff3b0',
    pinned     INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Pipelines de projet : étapes (JSON) + projets positionnés sur une étape
  CREATE TABLE IF NOT EXISTS pipelines (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    stages      TEXT NOT NULL DEFAULT '[]',
    created_by  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS pipeline_projects (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    pipeline_id    INTEGER NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
    title          TEXT NOT NULL,
    description    TEXT NOT NULL DEFAULT '',
    stage_index    INTEGER NOT NULL DEFAULT 0,
    responsable_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    color          TEXT NOT NULL DEFAULT '#4f46e5',
    created_by     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_pipeline_projects ON pipeline_projects(pipeline_id, stage_index);

  -- Règles de courrier (filtres). E2EE oblige : on ne matche que sur l'expéditeur
  -- (métadonnée visible du serveur) ; le contenu reste chiffré.
  CREATE TABLE IF NOT EXISTS mail_rules (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    match_from  TEXT NOT NULL,                 -- email exact ou domaine « @exemple.com »
    action_folder TEXT,                         -- 'archive' | 'trash' | NULL (laisser en boîte)
    action_star INTEGER NOT NULL DEFAULT 0,
    action_read INTEGER NOT NULL DEFAULT 0,
    enabled     INTEGER NOT NULL DEFAULT 1,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_mail_rules_user ON mail_rules(user_id);

  -- Réglages clé/valeur (config du connecteur, stockage partagé, etc.)
  CREATE TABLE IF NOT EXISTS settings (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL DEFAULT ''
  );

  -- Assistant IA via le connecteur (file de travaux). Crymios met en file, le
  -- connecteur récupère, appelle l'IA locale de l'org, puis renvoie la réponse.
  -- Désactivé par défaut (réglage ai_enabled). L'IA tourne CHEZ l'organisation.
  CREATE TABLE IF NOT EXISTS ai_jobs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    prompt      TEXT NOT NULL,
    answer      TEXT,
    status      TEXT NOT NULL DEFAULT 'pending',  -- pending | claimed | done | error
    error       TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    claimed_at  TEXT,
    answered_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_ai_jobs_status ON ai_jobs(status, id);
  CREATE INDEX IF NOT EXISTS idx_ai_jobs_user ON ai_jobs(user_id, id);

  -- Comptes mail EXTERNES (IMAP/SMTP). Voie totalement séparée du courrier interne
  -- E2EE : ces messages ne sont PAS chiffrés de bout en bout (impossible côté externe).
  -- Le mot de passe est scellé par une clé serveur (chiffré au repos).
  CREATE TABLE IF NOT EXISTS mail_accounts (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    email       TEXT NOT NULL,
    label       TEXT NOT NULL DEFAULT '',
    imap_host   TEXT NOT NULL,
    imap_port   INTEGER NOT NULL DEFAULT 993,
    smtp_host   TEXT NOT NULL,
    smtp_port   INTEGER NOT NULL DEFAULT 465,
    username    TEXT NOT NULL,
    sealed_pass TEXT NOT NULL,
    enabled     INTEGER NOT NULL DEFAULT 1,
    last_uid    INTEGER NOT NULL DEFAULT 0,
    last_sync   TEXT,
    last_error  TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS ext_messages (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id  INTEGER NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    direction   TEXT NOT NULL DEFAULT 'in',         -- 'in' | 'out'
    uid         INTEGER,                              -- UID IMAP (entrants)
    message_id  TEXT,
    from_addr   TEXT NOT NULL DEFAULT '',
    from_name   TEXT NOT NULL DEFAULT '',
    to_addr     TEXT NOT NULL DEFAULT '',
    subject     TEXT NOT NULL DEFAULT '',
    body_text   TEXT NOT NULL DEFAULT '',
    body_html   TEXT NOT NULL DEFAULT '',
    date        TEXT,
    folder      TEXT NOT NULL DEFAULT 'inbox',        -- 'inbox' | 'sent'
    is_read     INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(account_id, uid)
  );
  CREATE INDEX IF NOT EXISTS idx_ext_messages ON ext_messages(account_id, folder, id);

  -- Extension navigateur : capture de mots de passe → coffre (zéro-knowledge).
  -- L'extension chiffre vers la clé publique de l'utilisateur ; le serveur ne voit
  -- que du chiffré et se contente de déplacer les entrées en attente vers le coffre.
  CREATE TABLE IF NOT EXISTS vault_pending (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ciphertext TEXT NOT NULL,
    iv         TEXT NOT NULL,
    enc_key    TEXT NOT NULL,
    host       TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS extension_pairings (
    code_hash  TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS extension_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen  TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_mail_items_user_folder ON mail_items(user_id, folder);
  CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id);
  CREATE INDEX IF NOT EXISTS idx_recipients_message ON recipients(message_id);
  CREATE INDEX IF NOT EXISTS idx_message_keys ON message_keys(message_id, user_id);
  CREATE INDEX IF NOT EXISTS idx_events_owner ON events(owner_id, starts_at);
`);

// File d'attente d'envoi SMTP (« outbox ») : découple la requête HTTP de l'envoi
// réel. POST /accounts/:id/send écrit ici et rend la main tout de suite ; un worker
// draine la file via un transport SMTP poolé, avec retries à back-off. Voir
// services/outbox.js. (mail_accounts / users existent déjà → FK valides.)
db.exec(`
  CREATE TABLE IF NOT EXISTS mail_outbox (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id   INTEGER NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    payload      TEXT NOT NULL,                       -- JSON { to, cc, subject, text, html, inReplyTo }
    status       TEXT NOT NULL DEFAULT 'pending',     -- pending | sent | failed
    attempts     INTEGER NOT NULL DEFAULT 0,
    last_error   TEXT,
    next_attempt TEXT,                                -- ISO ; NULL = dès que possible
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at   TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_outbox_pending ON mail_outbox(status, next_attempt);
`);

// ── Remise directe : le serveur oublie un message dès que les appareils l'ont ──
// Voir services/remisedirecte.js pour le pourquoi et les limites exactes.
// Attention : pas de caractère accent-grave dans ces commentaires SQL, il fermerait
// le littéral gabarit JavaScript qui les entoure.
db.exec(`
  CREATE TABLE IF NOT EXISTS appareils (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    cle        TEXT NOT NULL,                 -- identifiant stable fourni par l'appareil
    nom        TEXT NOT NULL DEFAULT '',
    plateforme TEXT NOT NULL DEFAULT '',
    vu_a       TEXT NOT NULL DEFAULT (datetime('now')),
    cree_a     TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(user_id, cle)
  );

  -- Un accuse de reception attendu, par (message, appareil). La ligne disparait
  -- avec le message : c'est ce qui garantit qu'aucune trace ne survit a la purge.
  CREATE TABLE IF NOT EXISTS remises (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id     INTEGER NOT NULL REFERENCES mail_items(id) ON DELETE CASCADE,
    appareil_id INTEGER NOT NULL REFERENCES appareils(id) ON DELETE CASCADE,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    cree_a      TEXT NOT NULL DEFAULT (datetime('now')),
    recu_a      TEXT,
    UNIQUE(item_id, appareil_id)
  );
  CREATE INDEX IF NOT EXISTS idx_remises_attente ON remises(user_id, recu_a);

  -- Pièces jointes du courrier venu du DEHORS.
  --
  -- À ne pas confondre avec la table "attachments" ci-dessus, qui est le repli chiffré
  -- d'un transfert entre deux comptes Crymios. Ici les octets arrivent en clair du réseau
  -- (ils l'ont déjà traversé), et ils sont conservés parce qu'un courrier dont on ne
  -- garde que le nom des pièces jointes n'est pas un courrier reçu.
  --
  -- Les octets vivent dans des FICHIERS ("data/pj/<message>/<index>"), pas dans SQLite :
  -- une base qui grossit de 20 Mo par message rend chaque sauvegarde et chaque "VACUUM"
  -- proportionnels au poids des pièces jointes, pour une donnée qu'on ne lit qu'entière.
  --
  -- "etat" : 'attendue'  métadonnées connues, octets pas encore reçus
  --          'presente'  le fichier est là
  --          'absente'   la source ne l'avait pas (trop vieux, ou jamais incluse)
  --          'refusee'   le quota de la boîte était atteint : rien n'a été écrit
  CREATE TABLE IF NOT EXISTS mail_attachments (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id  INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    idx         INTEGER NOT NULL,
    filename    TEXT NOT NULL DEFAULT 'piece-jointe',
    mimetype    TEXT NOT NULL DEFAULT 'application/octet-stream',
    size        INTEGER NOT NULL DEFAULT 0,
    etat        TEXT NOT NULL DEFAULT 'attendue',
    source_id   TEXT,
    chemin      TEXT,
    essais      INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(message_id, idx)
  );
  CREATE INDEX IF NOT EXISTS idx_pj_attendues ON mail_attachments(etat, essais);
`);

}
