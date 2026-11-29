'use strict';
// F-A1B345: exercise the real Electron runtime and electron-updater instance.
// This is a non-installing smoke test: all artifacts are inert local text files.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app } = require('electron');
const { autoUpdater } = require('electron-updater');
const { creerGardeInstallation } = require('../desktop/maj-installation.cjs');

const timeout = setTimeout(() => {
  console.error('Electron updater smoke test timed out');
  app.exit(1);
}, 20000);

async function run() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'comet-native-update-'));
  try {
    const a = path.join(dir, 'signed-placeholder.exe');
    const b = path.join(dir, 'other-placeholder.exe');
    fs.writeFileSync(a, 'FICTITIOUS SIGNED ARTIFACT - NEVER EXECUTE');
    fs.writeFileSync(b, 'FICTITIOUS UNVERIFIED ARTIFACT - NEVER EXECUTE');
    // Do not download anything or call quitAndInstall/install.
    autoUpdater.downloadedUpdateHelper = { file: a };
    // In electron-updater 6.x installerPath is a read-only getter on BaseUpdater.
    // Exercise its actual derived value, never replace the getter in the test.
    assert.equal(autoUpdater.installerPath, a);
    const guard = creerGardeInstallation(autoUpdater);
    const sha512 = crypto.createHash('sha512').update(fs.readFileSync(a)).digest('base64');
    assert.deepEqual(await guard.recevoir({ version: '1.0.3', downloadedFile: a },
      async () => ({ ok: true, sha512 })), { ok: true });
    assert.equal(guard.peutInstaller(), true,
      'real electron-updater state must expose the verified artifact');
    autoUpdater.downloadedUpdateHelper.file = b;
    assert.equal(guard.peutInstaller(), false,
      'real electron-updater state must reject a substituted artifact');
    // Once a mismatch has revoked A, restoring its path must not resurrect authorization.
    autoUpdater.downloadedUpdateHelper.file = a;
    assert.equal(guard.peutInstaller(), false,
      'reverting to A must not revive an invalidated authorization');

    // Two overlapping verification callbacks on the real updater state:
    // A's delayed success must never authorize B while B's check is pending.
    let finishA;
    let finishB;
    const pendingA = guard.recevoir({ version: '1.0.4', downloadedFile: a },
      () => new Promise((resolve) => { finishA = resolve; }));
    autoUpdater.downloadedUpdateHelper.file = b;
    const pendingB = guard.recevoir({ version: '1.0.5', downloadedFile: b },
      () => new Promise((resolve) => { finishB = resolve; }));
    finishA({ ok: true, sha512 });
    assert.equal((await pendingA).raison, 'vérification obsolète',
      'stale A callback must be rejected after B has started');
    assert.equal(guard.peutInstaller(), false,
      'stale callback must not authorize the currently selected B');
    finishB({ ok: false, raison: 'signature invalide' });
    assert.equal((await pendingB).ok, false);
    assert.equal(guard.peutInstaller(), false);

    // A distinct B may be installed only after its own successful verification.
    const hashB = crypto.createHash('sha512').update(fs.readFileSync(b)).digest('base64');
    assert.deepEqual(await guard.recevoir({ version: '1.0.5', downloadedFile: b },
      async () => ({ ok: true, sha512: hashB })), { ok: true });
    assert.equal(guard.peutInstaller(), true);
    fs.writeFileSync(b, 'TAMPERED INERT TEXT - NEVER EXECUTE');
    assert.equal(guard.peutInstaller(), false,
      'changing bytes at the same path must invalidate the verified artifact');

    // An explicit new update check must revoke even an otherwise valid B.
    fs.writeFileSync(b, 'FICTITIOUS UNVERIFIED ARTIFACT - NEVER EXECUTE');
    assert.deepEqual(await guard.recevoir({ version: '1.0.5', downloadedFile: b },
      async () => ({ ok: true, sha512: hashB })), { ok: true });
    assert.equal(guard.peutInstaller(), true);
    guard.invalider();
    assert.equal(guard.peutInstaller(), false,
      'a new check must revoke prior installation authorization');

    console.log('F-A1B345 native Electron smoke: substitution, stale callbacks, tampering and check invalidation rejected');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
app.whenReady().then(run).then(() => {
  clearTimeout(timeout);
  app.exit(0);
}, (error) => {
  clearTimeout(timeout);
  console.error(error);
  app.exit(1);
});
