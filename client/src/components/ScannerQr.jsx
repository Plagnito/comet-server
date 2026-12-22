// Lit un QR code par la caméra avec le détecteur intégré au navigateur (BarcodeDetector :
// Chrome et Edge sur Android et macOS, Safari récent). Ailleurs, l'appelant propose de
// coller le texte du code. L'image ne quitte jamais l'appareil.
import { useEffect, useRef, useState } from 'react';
import { tr } from '../i18n.js';

export const lecturePossible = () => typeof window !== 'undefined' && 'BarcodeDetector' in window && !!navigator.mediaDevices?.getUserMedia;

export default function ScannerQr({ onTexte, onFermer }) {
  const video = useRef(null);
  const [erreur, setErreur] = useState('');

  useEffect(() => {
    let flux = null;
    let fini = false;
    let minuterie = null;
    (async () => {
      try {
        const formats = await window.BarcodeDetector.getSupportedFormats?.();
        if (formats && !formats.includes('qr_code')) throw new Error(tr("Ce navigateur ne sait pas lire les QR codes."));
        const detecteur = new window.BarcodeDetector({ formats: ['qr_code'] });
        flux = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
        if (fini) return;
        video.current.srcObject = flux;
        await video.current.play();
        const tour = async () => {
          if (fini) return;
          try {
            const trouves = await detecteur.detect(video.current);
            if (trouves[0]?.rawValue) { fini = true; onTexte(trouves[0].rawValue); return; }
          } catch { /* image pas encore prête */ }
          minuterie = setTimeout(tour, 250);
        };
        tour();
      } catch (e) {
        setErreur(e?.name === 'NotAllowedError' ? tr("Accès à la caméra refusé.") : (e?.message || tr("Caméra indisponible.")));
      }
    })();
    return () => { fini = true; clearTimeout(minuterie); flux?.getTracks().forEach((t) => t.stop()); };
  }, [onTexte]);

  return (
    <div style={{ marginTop: 6 }}>
      {erreur
        ? <div className="hint" style={{ color: 'var(--danger)' }}>{erreur}</div>
        : <video ref={video} muted playsInline aria-label={tr("Image de la caméra")} style={{ width: 240, maxWidth: '100%', borderRadius: 8, background: '#000' }} />}
      <div><button className="btn subtle" style={{ padding: '2px 8px', fontSize: 12, marginTop: 4 }} onClick={onFermer}>{tr("Fermer la caméra")}</button></div>
    </div>
  );
}
