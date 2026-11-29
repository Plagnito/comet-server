// Politique TLS commune à TOUS les chemins de connexion mail : vérification
// initiale, synchronisation ponctuelle, IMAP IDLE et envoi SMTP.
// Sans obligation explicite, un serveur qui retire STARTTLS des capacités peut
// pousser le client à poursuivre en clair (downgrade), y compris pour l'auth.
export const imapSecurity = (port) => {
  const secure = Number(port) === 993;
  return { secure, doSTARTTLS: !secure };
};

export const smtpSecurity = (port) => {
  const secure = Number(port) === 465;
  return { secure, requireTLS: !secure };
};
