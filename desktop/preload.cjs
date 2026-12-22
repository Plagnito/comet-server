// Pont sécurisé renderer ↔ main : expose une petite API de bureau à l'UI Comet.
// contextIsolation reste actif ; on n'expose QUE le strict nécessaire.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cometDesktop', {
  isDesktop: true,
  getAutoStart: () => ipcRenderer.invoke('autostart:get'),
  setAutoStart: (enabled) => ipcRenderer.invoke('autostart:set', !!enabled),
  downloads: {
    get: () => ipcRenderer.invoke('dl:get'),
    choose: () => ipcRenderer.invoke('dl:choose'),
    clear: () => ipcRenderer.invoke('dl:clear'),
  },
  torrent: {
    get: () => ipcRenderer.invoke('torrent:get'),
    set: (opts) => ipcRenderer.invoke('torrent:set', opts),
    seed: (name, data) => ipcRenderer.invoke('torrent:seed', { name, data }),
    config: (opts) => ipcRenderer.invoke('torrent:config', opts),
    download: (magnet) => ipcRenderer.invoke('torrent:download', magnet),
  },
  windowControls: {
    minimize: () => ipcRenderer.send('window:minimize'),
    maximize: () => ipcRenderer.send('window:maximize'),
    close: () => ipcRenderer.send('window:close'),
    isMaximized: () => ipcRenderer.invoke('window:isMaximized'),
    onMaximizeChange: (cb) => { const h = (_e, v) => cb(!!v); ipcRenderer.on('window:maximized', h); return () => ipcRenderer.removeListener('window:maximized', h); },
  },
  // Mise à jour automatique du shell natif : l'UI est prévenue quand une nouvelle
  // version est téléchargée et prête (installée au prochain quit, ou tout de suite).
  // Serveur Comet utilisé par l'app : lu, testé, choisi, ou à rechoisir.
  serveur: {
    get: () => ipcRenderer.invoke('serveur:get'),
    tester: (adresse) => ipcRenderer.invoke('serveur:tester', String(adresse || '')),
    utiliser: (adresse) => ipcRenderer.invoke('serveur:utiliser', String(adresse || '')),
    chercher: () => ipcRenderer.invoke('serveur:chercher'),
    changer: () => ipcRenderer.invoke('serveur:changer'),
  },
  // Box maison sur le réseau local : le pont ne transporte que des trames déjà chiffrées de
  // bout en bout par la page (desktop/canal-local.cjs).
  canalLocal: {
    ouvrir: (adresse) => ipcRenderer.invoke('canal:ouvrir', String(adresse || '')),
    envoyer: (id, trame) => ipcRenderer.send('canal:envoyer', id, trame),
    fermer: (id) => ipcRenderer.send('canal:fermer', id),
    surTrame: (cb) => { const h = (_e, id, t) => cb(id, t); ipcRenderer.on('canal:trame', h); return () => ipcRenderer.removeListener('canal:trame', h); },
    surFin: (cb) => { const h = (_e, id, code) => cb(id, code); ipcRenderer.on('canal:fin', h); return () => ipcRenderer.removeListener('canal:fin', h); },
  },
  // Archivage du courrier sur clé USB (desktop/archive-usb.cjs) : la page chiffre, le pont
  // n'écrit et ne relit que dans le dossier « Crymios-Archive » d'une clé désignée.
  archive: {
    cles: () => ipcRenderer.invoke('archive:cles'),
    designer: (libelle) => ipcRenderer.invoke('archive:designer', String(libelle || '')),
    ecrire: (racine, compte, nom, octets) => ipcRenderer.invoke('archive:ecrire', { racine, compte, nom, octets }),
    lister: (racine, compte) => ipcRenderer.invoke('archive:lister', { racine, compte }),
    lire: (racine, compte, nom) => ipcRenderer.invoke('archive:lire', { racine, compte, nom }),
  },
  // Remise directe (desktop/courrier-local.cjs) : la page chiffre, le pont n'écrit et ne
  // relit que dans le dossier « Courrier-local » des données de l'app.
  courrierLocal: {
    identite: () => ipcRenderer.invoke('local:identite'),
    ecrire: (compte, nom, octets) => ipcRenderer.invoke('local:ecrire', { compte, nom, octets }),
    lister: (compte) => ipcRenderer.invoke('local:lister', { compte }),
    lire: (compte, nom) => ipcRenderer.invoke('local:lire', { compte, nom }),
    supprimer: (compte, nom) => ipcRenderer.invoke('local:supprimer', { compte, nom }),
  },
  // Relais de courrier personnel (desktop/relais-courrier.cjs) : le pont transporte des requêtes
  // déjà signées et des réponses scellées, vers le relais de la personne seulement.
  relais: {
    demander: (requete) => ipcRenderer.invoke('relais:demander', requete),
    lire: (compte) => ipcRenderer.invoke('relais:lire', { compte }),
    regler: (compte, url) => ipcRenderer.invoke('relais:regler', { compte, url }),
    // L'assistant qui l'installe (desktop/installer-relais.cjs). L'accès à Cloudflare n'arrive jamais ici.
    assistant: (geste, p) => ipcRenderer.invoke(`assistant:${['possible', 'connecter', 'examiner', 'poser', 'diriger', 'finir'].includes(geste) ? geste : 'inconnu'}`, p),
  },
  update: {
    onDownloaded: (cb) => { const h = (_e, info) => cb(info || {}); ipcRenderer.on('update:downloaded', h); return () => ipcRenderer.removeListener('update:downloaded', h); },
    install: () => ipcRenderer.invoke('update:install'),
  },
});
