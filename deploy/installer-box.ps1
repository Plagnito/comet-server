# ─────────────────────────────────────────────────────────────────────────────
#  Installe une BOX MAISON Crymios sur un PC Windows qui reste allumé (chantier E1).
#
#  Le plus simple, depuis Crymios (Paramètres → Confidentialité → Box maison), dans
#  PowerShell, SANS droits d'administrateur :
#
#    & ([scriptblock]::Create((irm https://<votre-serveur>/api/box/installer.ps1))) -Jeton cbx_…
#
#  Fait : vérifie Node, télécharge le code de la box AUPRÈS DE VOTRE SERVEUR (même version
#  que lui), l'installe dans votre profil (%LOCALAPPDATA%\CrymiosBox), la lance en arrière-plan
#  et au démarrage de votre session, la relance si elle s'arrête, puis affiche le code de
#  vérification. Relancer la même commande (le jeton peut alors être omis) met la box à jour.
#
#  Options :
#    -Central <url>        adresse du serveur Crymios (par défaut : celui qui a servi ce script)
#    -PortLocal <n>        port sur le réseau de la maison (défaut 4799 ; 0 = désactivé)
#    -Dossier <chemin>     où installer (défaut %LOCALAPPDATA%\CrymiosBox)
#    -SansDemarrageAuto    ne pas lancer la box à l'ouverture de session
#    -Desinstaller         retire la box (code, lancement automatique) ; GARDE les données
# ─────────────────────────────────────────────────────────────────────────────
param(
  [string]$Jeton = '',
  [string]$Central = '',
  [int]$PortLocal = -1,
  [string]$Dossier = '',
  [switch]$SansDemarrageAuto,
  [switch]$Desinstaller
)

$ErrorActionPreference = 'Stop'
$CentralParDefaut = ''
$NomRun = 'CrymiosBox'
$CleRun = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'

function Dire($t)   { Write-Host "`n> $t" -ForegroundColor Magenta }
function Ok($t)     { Write-Host "  + $t" -ForegroundColor Green }
function Alerte($t) { Write-Host "  ! $t" -ForegroundColor Yellow }
function Echec($t)  { Write-Host "`nx $t" -ForegroundColor Red; throw $t }

if (-not $Dossier) { $Dossier = Join-Path $env:LOCALAPPDATA 'CrymiosBox' }
$Code = Join-Path $Dossier 'code'
$Donnees = Join-Path $Dossier 'donnees'
$Conf = Join-Path $Dossier 'box.json'
$Lanceur = Join-Path $Dossier 'lancer-box.ps1'
$Journal = Join-Path $Dossier 'box.log'

# Arrête la box en cours (le lanceur, puis Node) : tout ce qui tourne depuis ce dossier.
function Arreter-Box {
  $motif = [regex]::Escape($Dossier)
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='pwsh.exe' OR Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -match $motif -and $_.ProcessId -ne $PID } |
    ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop } catch { } }
}

if ($Desinstaller) {
  Dire 'Désinstallation de la box'
  Arreter-Box
  Remove-ItemProperty -Path $CleRun -Name $NomRun -ErrorAction SilentlyContinue
  foreach ($p in @($Code, "$Code.ancien", $Lanceur, $Conf)) { if (Test-Path $p) { Remove-Item $p -Recurse -Force } }
  Ok 'code, lancement automatique et configuration retirés'
  # Les données sont le courrier que la box garde, peut-être le seul exemplaire : on ne les
  # efface jamais sans qu'on le demande explicitement.
  if (Test-Path $Donnees) { Alerte "données gardées dans $Donnees (effacez-les vous-même si vous n'en voulez plus)" }
  return
}

# Réinstallation / mise à jour : on reprend la configuration existante.
if (Test-Path $Conf) {
  $ancienne = Get-Content $Conf -Raw | ConvertFrom-Json
  if (-not $Jeton) { $Jeton = $ancienne.jeton }
  if (-not $Central) { $Central = $ancienne.central }
  if ($PortLocal -lt 0) { $PortLocal = [int]$ancienne.portLocal }
}
if (-not $Central) { $Central = $CentralParDefaut }
if ($PortLocal -lt 0) { $PortLocal = 4799 }
$Central = $Central.TrimEnd('/')
if (-not $Jeton) { Echec 'Jeton de box manquant. Créez-le dans Crymios : Paramètres → Confidentialité → Box maison.' }
if (-not $Jeton.StartsWith('cbx_')) { Echec 'Ce jeton ne ressemble pas à un jeton de box (cbx_…).' }
if ($Central -notmatch '^https?://[A-Za-z0-9.-]+(:\d{1,5})?$') { Echec 'Adresse du serveur Crymios manquante ou invalide (-Central https://…).' }
if ($PortLocal -lt 0 -or $PortLocal -gt 65535) { Echec '-PortLocal attend un port (0 = désactivé).' }

# ── 1. Node ──────────────────────────────────────────────────────────────────
Dire 'Node'
$node = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $node) { Echec "Node n'est pas installé. Installez-le (winget install OpenJS.NodeJS.LTS), ouvrez une NOUVELLE fenêtre PowerShell, puis relancez cette commande." }
$v = (& $node.Source -p 'process.versions.node').Trim()
$p = $v.Split('.')
if ([int]$p[0] -lt 22 -or ([int]$p[0] -eq 22 -and [int]$p[1] -lt 5)) { Echec "Node $v est trop ancien : la box demande Node 22.5 ou plus récent (winget upgrade OpenJS.NodeJS.LTS)." }
$npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
if (-not $npm) { Echec 'npm est introuvable à côté de Node.' }
Ok "Node $v"

# ── 2. Code de la box, auprès du serveur ─────────────────────────────────────
Dire "Téléchargement de la box depuis $Central"
New-Item -ItemType Directory -Force -Path $Dossier, $Donnees | Out-Null
$tmp = Join-Path $Dossier ('tmp-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path (Join-Path $tmp 'code') | Out-Null
try {
  $archive = Join-Path $tmp 'paquet.tar.gz'
  try {
    Invoke-WebRequest -UseBasicParsing -Uri "$Central/api/box/paquet" -Headers @{ Authorization = "Bearer $Jeton" } -OutFile $archive
  } catch {
    $statut = $null
    if ($_.Exception.Response) { $statut = [int]$_.Exception.Response.StatusCode }
    if ($statut) { Echec "Le serveur refuse le téléchargement (HTTP $statut) : jeton invalide, ou box retirée/remplacée dans Crymios." }
    Echec "Serveur injoignable ($Central)."
  }
  & tar.exe -xzf $archive -C (Join-Path $tmp 'code')
  if ($LASTEXITCODE -ne 0) { Echec "Archive illisible (tar a échoué)." }
  $version = ''
  $fv = Join-Path $tmp 'code\server\box\VERSION'
  if (Test-Path $fv) { $version = (Get-Content $fv -Raw).Trim() }
  if ($version.Length -gt 7) { $version = $version.Substring(0, 7) }
  Ok "version $version"

  Dire 'Dépendances (npm ci, une à quelques minutes)'
  Push-Location (Join-Path $tmp 'code\server')
  try {
    & $npm.Source ci --omit=dev --no-audit --no-fund --loglevel=error | Out-Null
    if ($LASTEXITCODE -ne 0) { Echec 'npm ci a échoué (voir les messages ci-dessus).' }
  } finally { Pop-Location }
  Ok 'installées'

  # Remplacement d'un bloc : l'ancien code reste en place tant que le nouveau n'est pas prêt.
  Arreter-Box
  if (Test-Path "$Code.ancien") { Remove-Item "$Code.ancien" -Recurse -Force }
  if (Test-Path $Code) { Rename-Item $Code "$Code.ancien" }
  Move-Item (Join-Path $tmp 'code') $Code
  if (Test-Path "$Code.ancien") { Remove-Item "$Code.ancien" -Recurse -Force }
} finally {
  if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue }
}

# ── 3. Configuration et lanceur ──────────────────────────────────────────────
# Le jeton ne vit que dans box.json, dans le profil de l'utilisateur. On retire l'héritage
# des droits du dossier : seul ce compte (et SYSTEM) peut le lire.
[pscustomobject]@{ central = $Central; jeton = $Jeton; portLocal = $PortLocal } | ConvertTo-Json | Set-Content -Path $Conf -Encoding UTF8
& icacls.exe $Dossier /inheritance:r /grant:r "$($env:USERNAME):(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' | Out-Null

$texteLanceur = @'
# Lanceur de la box maison Crymios : relance la box si elle s'arrête (comme Restart=always
# sous Linux), sauf si le serveur a refusé son jeton (code 3) ou si la configuration manque (2).
$ici = Split-Path -Parent $MyInvocation.MyCommand.Path
$conf = Get-Content (Join-Path $ici 'box.json') -Raw | ConvertFrom-Json
$env:COMET_CENTRAL = $conf.central
$env:COMET_BOX_JETON = $conf.jeton
$env:COMET_BOX_DATA = Join-Path $ici 'donnees'
$env:COMET_BOX_PORT_LOCAL = [string]$conf.portLocal
$journal = Join-Path $ici 'box.log'
while ($true) {
  if ((Test-Path $journal) -and (Get-Item $journal).Length -gt 5MB) { Move-Item $journal "$journal.1" -Force }
  Add-Content $journal ("`n--- démarrage " + (Get-Date -Format 's') + " ---") -Encoding UTF8
  # Par cmd : sa redirection recopie les octets de Node (UTF-8) tels quels, là où celle de
  # Windows PowerShell 5.1 les réécrirait en UTF-16.
  $index = Join-Path $ici 'code\server\box\index.js'
  & cmd.exe /d /c "node.exe `"$index`" >> `"$journal`" 2>&1"
  $code = $LASTEXITCODE
  Add-Content $journal "--- arrêt (code $code) ---" -Encoding UTF8
  if ($code -eq 2 -or $code -eq 3) { break }
  Start-Sleep -Seconds 10
}
'@
Set-Content -Path $Lanceur -Value $texteLanceur -Encoding UTF8
$commande = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Lanceur`""

# ── 4. Lancement (et au démarrage de la session) ─────────────────────────────
Dire 'Lancement'
if ($SansDemarrageAuto) {
  Remove-ItemProperty -Path $CleRun -Name $NomRun -ErrorAction SilentlyContinue
  Alerte 'lancement automatique désactivé (-SansDemarrageAuto) : relancez cette commande après un redémarrage'
} else {
  Set-ItemProperty -Path $CleRun -Name $NomRun -Value $commande
  Ok "lancée à chaque ouverture de session (Paramètres Windows → Applications → Démarrage : « $NomRun »)"
}
$debut = if (Test-Path $Journal) { (Get-Item $Journal).Length } else { 0 }
Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', $Lanceur) -WindowStyle Hidden
Ok 'démarrée'

# ── 5. Le code de vérification ───────────────────────────────────────────────
Dire 'Vérification'
$codeVerif = $null
for ($i = 0; $i -lt 45 -and -not $codeVerif; $i++) {
  Start-Sleep -Seconds 2
  if (Test-Path $Journal) {
    $flux = [System.IO.File]::Open($Journal, 'Open', 'Read', 'ReadWrite')
    try {
      if ($flux.Length -gt $debut) { [void]$flux.Seek($debut, 'Begin') }
      $lu = (New-Object System.IO.StreamReader($flux, [System.Text.Encoding]::UTF8)).ReadToEnd()
    } finally { $flux.Close() }
    $m = [regex]::Matches($lu, 'code de vérification : ([0-9 ]+)')
    if ($m.Count) { $codeVerif = $m[$m.Count - 1].Groups[1].Value.Trim() }
    elseif ($lu -match '--- arrêt \(code [23]\) ---') { break }
  }
}
if ($codeVerif) {
  Write-Host "`n  Code de vérification de la box :`n"
  Write-Host "      $codeVerif`n" -ForegroundColor White
  Write-Host '  Comparez-le à celui affiché dans Crymios (Paramètres → Confidentialité → Box maison),'
  Write-Host '  puis confirmez dans Crymios : vos appareils se relieront à la box par un canal chiffré.'
} else {
  Alerte "Pas encore de code : la box attend l'identité de votre compte. Ouvrez Crymios une fois ;"
  Alerte "le code apparaîtra sur la page de la box ci-dessous. Journal : $Journal"
}
if ($PortLocal -ne 0) {
  Write-Host "`n  Page de la box sur votre réseau :"
  Write-Host "      http://$($env:COMPUTERNAME.ToLower()).local:$PortLocal/"
  Write-Host "      http://127.0.0.1:$PortLocal/  (sur ce PC)"
}
Write-Host ''
Alerte 'Ce PC doit rester allumé et ne pas se mettre en veille pour que la box relève le courrier.'
Ok "Box installée. Journal : $Journal"
