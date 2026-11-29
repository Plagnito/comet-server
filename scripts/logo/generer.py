# Génère toutes les images du logo de Crymios (la constellation, choisie le 26/11/2026).
#   python scripts/logo/generer.py        (Pillow requis : pip install pillow)
#
# Le dessin est le même que client/src/components/Marque.jsx et client/public/logo.svg :
# un carré nuit, des serveurs reliés qui dessinent un C, et l'étoile (le vôtre). Sous 28 px,
# la version simplifiée : le tracé épais et l'étoile, sans les nœuds (illisibles en petit).
# On dessine 8 fois plus grand puis on réduit : les bords restent nets à toutes les tailles.
import io
import os
import struct
from PIL import Image, ImageDraw

RACINE = os.path.normpath(os.path.join(os.path.dirname(__file__), '..', '..'))

NUIT = (13, 16, 48)
LIEN = (158, 164, 255)
HALO = (142, 148, 230)
NOEUD = (232, 234, 244)
BLANC = (255, 255, 255)
TRACE = [(68, 27), (32, 30), (24, 58), (40, 79), (70, 75)]
NOEUDS = TRACE[1:]
ETOILE = [(68, 13), (71.5, 23.5), (82, 27), (71.5, 30.5), (68, 41), (64.5, 30.5), (54, 27), (64.5, 23.5)]


def _trait(d, pts, couleur, largeur):
    d.line(pts, fill=couleur, width=round(largeur), joint='curve')
    r = largeur / 2
    for x, y in (pts[0], pts[-1]):
        d.ellipse([x - r, y - r, x + r, y + r], fill=couleur)


def dessin(cote, petit=None, tuile=True, plein=False, echelle=1.0):
    """Le logo sur un carré de `cote` px. tuile : carré nuit arrondi ; plein : fond nuit sur
    tout le carré (icônes « maskable », iPhone) ; echelle : taille du dessin dans le carré."""
    if petit is None:
        petit = cote < 28
    S = max(cote * 8, 1024)
    img = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if plein:
        d.rectangle([0, 0, S, S], fill=NUIT)
    elif tuile:
        k = S / 100
        d.rounded_rectangle([2 * k, 2 * k, 98 * k, 98 * k], radius=22 * k, fill=NUIT)
    k = S / 100 * echelle
    dec = (S - 100 * k) / 2
    p = lambda pts: [(dec + x * k, dec + y * k) for x, y in pts]
    if petit:
        _trait(d, p(TRACE), NOEUD, 8 * k)
    else:
        _trait(d, p(TRACE), LIEN, 3.5 * k)
        halo = Image.new('RGBA', (S, S), (0, 0, 0, 0))
        hx, hy = p([(68, 27)])[0]
        ImageDraw.Draw(halo).ellipse([hx - 10 * k, hy - 10 * k, hx + 10 * k, hy + 10 * k], fill=HALO + (round(0.45 * 255),))
        img = Image.alpha_composite(img, halo)
        d = ImageDraw.Draw(img)
        for x, y in p(NOEUDS):
            d.ellipse([x - 5.5 * k, y - 5.5 * k, x + 5.5 * k, y + 5.5 * k], fill=NOEUD)
    d.polygon(p(ETOILE), fill=BLANC)
    return img.resize((cote, cote), Image.LANCZOS)


def ico(chemin, tailles):
    """Fichier .ico à entrées PNG : chaque taille a SON dessin (simplifié sous 28 px)."""
    images = []
    for t in tailles:
        b = io.BytesIO()
        dessin(t).save(b, 'PNG', optimize=True)
        images.append((t, b.getvalue()))
    entete = struct.pack('<HHH', 0, 1, len(images))
    decalage = 6 + 16 * len(images)
    repertoire, donnees = b'', b''
    for t, png in images:
        repertoire += struct.pack('<BBBBHHII', t % 256, t % 256, 0, 0, 1, 32, len(png), decalage + len(donnees))
        donnees += png
    with open(chemin, 'wb') as f:
        f.write(entete + repertoire + donnees)


def ecrire(img, *chemin):
    fichier = os.path.join(RACINE, *chemin)
    os.makedirs(os.path.dirname(fichier), exist_ok=True)
    img.save(fichier, optimize=True)
    print(os.path.relpath(fichier, RACINE).replace('\\', '/'), img.size)


# Site et application web (PWA).
ecrire(dessin(192), 'client', 'public', 'icon-192.png')
ecrire(dessin(512), 'client', 'public', 'icon-512.png')
ecrire(dessin(512, plein=True, echelle=0.78), 'client', 'public', 'icon-maskable-512.png')
ecrire(dessin(180, plein=True, echelle=0.86), 'client', 'public', 'apple-touch-icon.png')

# Application de bureau : Windows (.ico), Linux et Mac (.png, converti par electron-builder).
ico(os.path.join(RACINE, 'desktop', 'build', 'icon.ico'), [16, 20, 24, 32, 40, 48, 64, 128, 256])
print('desktop/build/icon.ico')
ecrire(dessin(1024), 'desktop', 'build', 'icon.png')
