# Crymios server

Your own [Crymios](https://github.com/Plagnito/comet-server) server in one command: mail, team
chat, calendar, tasks, notes and a password vault. Mail, chat, the vault and video calls are
**end-to-end encrypted**: the server stores and relays them without being able to read them.
The calendar, contacts, tasks and notes are not end-to-end encrypted.

The interface is in French.

## Requirements

- **Node.js 22.13 or newer** (Crymios uses Node's built-in SQLite).
- To use it from other devices: an **HTTPS** address in front of the server (browsers only
  allow the encryption APIs on secure origins). See
  [Reach your server from the Internet](https://github.com/Plagnito/comet-server#reach-your-server-from-the-internet).

## Start

```bash
npx @plagnito/crymios-server init     # creates ~/crymios-server and its settings
npx @plagnito/crymios-server start    # http://localhost:4800
npx @plagnito/crymios-server code     # installation code for the first administrator
```

Open **http://localhost:4800** and create the first account: it asks for the installation
code and becomes the administrator. Once your accounts exist, set `COMET_INSCRIPTION=fermee`
in `~/crymios-server/.env` to close sign-ups, then restart.

Options of `init`: `--dossier <path>` (server folder, default `~/crymios-server`),
`--port <n>` (default 4800), `--adresse https://crymios.example.com` (public address),
`--ecoute 0.0.0.0` (listen on the network instead of this machine only),
`--inscription fermee`. Every other command takes the same `--dossier`.

Everything the server writes (database, attachments, secrets, settings) lives in the server
folder, never in the package: updating or reinstalling the package loses nothing. Back up
that folder.

## Run it at boot (Linux)

```bash
sudo npm install -g @plagnito/crymios-server
crymios-server init --dossier /home/you/crymios-server          # as your normal user
sudo crymios-server install-service --dossier /home/you/crymios-server --utilisateur you
```

This writes a hardened systemd service (`crymios-server`) that runs as that user and can only
write to the server folder. Remove it with `sudo crymios-server install-service --desinstaller`
(the server folder is kept).

Update: `sudo npm install -g @plagnito/crymios-server@latest && sudo systemctl restart crymios-server`

## License

GNU AGPL v3. If you offer a modified version to other people over a network, you must give
them its source code. Source: https://github.com/Plagnito/comet-server
