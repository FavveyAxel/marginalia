import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';

// Les feuilles @fontsource déclarent chaque police en woff2 puis en woff (repli pour d'anciens
// navigateurs). Le Chromium d'Electron lit le woff2 : les .woff ne sont jamais chargés (≈ 390 Ko
// dans l'app). On retire la déclaration de repli et les fichiers du paquet.
function dropWoffFallbacks(): Plugin {
  const fallback = /,\s*url\(([^)]*?\.woff)\)\s*format\((["'])woff\2\)/g;
  return {
    name: 'marginalia:drop-woff-fallbacks',
    apply: 'build',
    generateBundle: {
      // « post » : après la finalisation du CSS (adresses des fichiers résolues, minification).
      order: 'post',
      handler(_o, bundle) {
        for (const f of Object.values(bundle)) {
          if (f.type !== 'asset' || !f.fileName.endsWith('.css')) continue;
          const css = typeof f.source === 'string' ? f.source : Buffer.from(f.source).toString('utf8');
          f.source = css.replace(fallback, '');
        }
        for (const name of Object.keys(bundle)) if (name.endsWith('.woff')) delete bundle[name];
      },
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [react(), dropWoffFallbacks()],
  build: {
    outDir: 'dist',
    target: 'chrome120',
    chunkSizeWarningLimit: 4000,
    // Une seule feuille de styles, chargée d'emblée : les vues sont découpées en morceaux chargés à
    // la demande (src/lazyViews.ts), mais l'ordre de la cascade CSS reste celui d'avant le découpage.
    cssCodeSplit: false,
  },
  server: { port: 5173 },
  // Décodeurs HEIC / TIFF du worker de conversion (src/features/reader/image/convert.worker.ts) :
  // pré-optimisés au démarrage du serveur de développement, sinon leur découverte tardive recharge la page.
  optimizeDeps: { include: ['heic-decode/lib.js', 'utif', 'libheif-js/libheif-wasm/libheif-bundle.mjs', 'nspell', 'diff', 'marked', 'dompurify'] },
});
