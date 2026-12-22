import { defineConfig } from 'vitest/config';

// Chaque fichier lance son propre `wrangler dev` (le vrai moteur de Cloudflare, en local) sur un
// port libre et un dossier jetable : ils tournent en parallèle sans se gêner.
export default defineConfig({ test: { include: ['test/**/*.test.js'], testTimeout: 20_000, hookTimeout: 60_000 } });
