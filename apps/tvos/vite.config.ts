// The game as one classic script (game.js) for the JavaScriptCore host, which has no module
// loader: the same entry as the web build (apps/web/src/main.tsx), with stages inlined instead of
// split into chunks. Built by `node scripts/tvos.ts build --game` into apps/tvos/dist/.
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { discoverSongs } from '../../scripts/songCatalog.ts';

const root = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));

export default defineConfig({
  root: root('apps/web'),
  plugins: [react(), {
    // Apple TV has no webcam; drop the worker constructor before Vite's worker plugin bundles
    // the 173 KB MediaPipe worker into apps/tvos/dist/assets/.
    name: 'tvos-no-webcam-worker',
    enforce: 'pre',
    transform(code, id) {
      if (!id.replace(/\\/g, '/').endsWith('/packages/pose/browser/WebcamPoseSource.ts')) return null;
      return code.replace(/new Worker\(new URL\(['"]\.\/pose\.worker\.ts['"],\s*import\.meta\.url\)[^)]*\)/g, "(() => { throw Error('Webcam unsupported'); })()");
    },
  }, {
    name: 'song-discovery',
    async writeBundle(options) {
      const catalog = await discoverSongs(root('apps/web/public/songs/'));
      await mkdir(`${options.dir}/songs`, { recursive: true });
      await writeFile(`${options.dir}/songs/manifest.json`, JSON.stringify(catalog, null, 2) + '\n');
    },
  }],
  resolve: { dedupe: ['react', 'react-dom', 'three', '@react-three/fiber'] },
  // Classic scripts have no import.meta; the host's page URL stands in for the script's.
  define: { 'import.meta.url': JSON.stringify('http://aerodance.local/game.js'), __TVOS__: true },
  worker: { format: 'iife' },
  build: {
    outDir: root('apps/tvos/dist'),
    emptyOutDir: true,
    target: 'es2022',
    modulePreload: false,
    rolldownOptions: {
      input: root('apps/web/src/main.tsx'),
      output: { format: 'iife', entryFileNames: 'game.js', assetFileNames: 'assets/[name]-[hash][extname]', inlineDynamicImports: true },
    },
  },
});
