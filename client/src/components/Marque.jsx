// Logo de Crymios : la constellation (choisi le 26/11/2026). Des serveurs reliés qui dessinent
// un C ; l'étoile, c'est le vôtre. Sous 28 px, la version simplifiée : le tracé épais et
// l'étoile, sans les nœuds, illisibles en petit. Même dessin que client/public/logo.svg et
// que les icônes générées par scripts/logo/generer.py.
const TRACE = '68,27 32,30 24,58 40,79 70,75';
const NOEUDS = [[32, 30], [24, 58], [40, 79], [70, 75]];
const ETOILE = '68,13 71.5,23.5 82,27 71.5,30.5 68,41 64.5,30.5 54,27 64.5,23.5';

export default function Marque({ size = 32, titre, className, style }) {
  const petit = size < 28;
  return (
    <svg
      viewBox="0 0 100 100"
      width={size}
      height={size}
      className={className}
      style={{ display: 'block', flex: 'none', ...style }}
      role={titre ? 'img' : undefined}
      aria-label={titre || undefined}
      aria-hidden={titre ? undefined : true}
      focusable="false"
    >
      <rect x="2" y="2" width="96" height="96" rx="22" fill="#0d1030" />
      {petit ? (
        <polyline points={TRACE} fill="none" stroke="#e8eaf4" strokeWidth="8" strokeLinejoin="round" strokeLinecap="round" />
      ) : (
        <>
          <polyline points={TRACE} fill="none" stroke="#9ea4ff" strokeWidth="3.5" strokeLinejoin="round" strokeLinecap="round" />
          <circle cx="68" cy="27" r="10" fill="#8e94e6" opacity="0.45" />
          {NOEUDS.map(([x, y]) => <circle key={`${x}-${y}`} cx={x} cy={y} r="5.5" fill="#e8eaf4" />)}
        </>
      )}
      <polygon points={ETOILE} fill="#ffffff" />
    </svg>
  );
}
