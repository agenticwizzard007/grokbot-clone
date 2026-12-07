import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const API = process.env.SWARM_API ?? 'http://localhost:8787';

// Fonts every screen paints with: Inter regular and semibold (Latin) and the
// Instrument Sans heading face. The files are fingerprinted, so the preload
// links are added after the bundle exists. Inter 500 and the non-Latin files
// stay on demand so the preloads do not compete with the app's JavaScript.
const PRELOAD_FONTS = [/^inter-400-latin\.woff2$/, /^inter-600-latin\.woff2$/, /^instrument-sans-latin-wght-normal\.woff2$/];

function preloadFonts(): Plugin {
  return {
    name: 'swarm-preload-fonts',
    transformIndexHtml: {
      order: 'post',
      handler(html, context) {
        const files = context.bundle
          ? Object.values(context.bundle).filter(file => file.type === 'asset' && (file.originalFileNames ?? []).some(name => PRELOAD_FONTS.some(pattern => pattern.test(name.split('/').pop() ?? '')))).map(file => `/${file.fileName}`)
          : ['/src/assets/fonts/inter-400-latin.woff2', '/src/assets/fonts/inter-600-latin.woff2'];
        const links = files.sort().map(href => `    <link rel="preload" href="${href}" as="font" type="font/woff2" crossorigin />`).join('\n');
        // Right after the charset and viewport, ahead of the boot script and bundles.
        return html.replace(/(<meta name="viewport"[^>]*>\n)/, `$1${links}\n`);
      },
    },
  };
}

export default defineConfig({
  plugins: [react(), preloadFonts()],
  resolve: {
    alias: { '@shared': fileURLToPath(new URL('../server/src', import.meta.url)) },
  },
  server: {
    port: 5173,
    strictPort: true,
    // Worktrees can share the repository’s installed dependencies via symlinks.
    fs: { allow: [fileURLToPath(new URL('..', import.meta.url)), realpathSync(fileURLToPath(new URL('../node_modules', import.meta.url)))] },
    proxy: {
      '/api': { target: API, changeOrigin: false, ws: true },
      '/download': { target: API, changeOrigin: false },
    },
  },
  // noVNC uses top-level await, so target ES2022+.
  build: { manifest: true, target: 'es2022', chunkSizeWarningLimit: 1200 },
});
