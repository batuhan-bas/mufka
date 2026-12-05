// Build configuration (electron-vite). The sources keep their places; this only
// points each process at its entry:
//   main.js          -> out/main/index.js
//   mcp/server.mjs   -> out/main/mcp-server.js (the MCP server for AI clients)
//   preload.js       -> out/preload/index.js (CommonJS, required by sandboxed preloads)
//   index.html       -> out/renderer/index.html
//   src/export.html  -> out/renderer/src/export.html (offscreen PDF export page)
import { resolve, join } from 'node:path';
import { cpSync } from 'node:fs';
import { defineConfig } from 'electron-vite';

const root = import.meta.dirname;

// Excalidraw's fonts, copied next to the built renderer so Draw never fetches
// them from a CDN (src/draw.js sets EXCALIDRAW_ASSET_PATH). The CJK fallback
// font (Xiaolai, 12 MB) is left out; such text uses a system font.
function excalidrawFonts() {
  return {
    name: 'mufka-excalidraw-fonts',
    apply: 'build',
    writeBundle(options) {
      const from = resolve(root, 'node_modules/@excalidraw/excalidraw/dist/prod/fonts');
      cpSync(from, join(options.dir, 'excalidraw/fonts'), { recursive: true, filter: (p) => !p.includes('Xiaolai') });
    },
  };
}

// The dev server adds the CSS that modules import (Excalidraw's) as inline
// <style> tags, which the page's policy (style-src 'self') blocks; the build
// writes them to files. So only `npm run dev` allows inline styles.
function devInlineStyles() {
  return {
    name: 'mufka-dev-inline-styles',
    apply: 'serve',
    transformIndexHtml: (html) => html.replace("style-src 'self'", "style-src 'self' 'unsafe-inline'"),
  };
}

export default defineConfig({
  main: {
    build: {
      rollupOptions: {
        // mcp-server: the MCP server AI clients start (mcp/server.mjs), run by
        // the app's own binary with ELECTRON_RUN_AS_NODE=1; it shares no code
        // with main.js beyond the lib modules both use.
        input: { index: resolve(root, 'main.js'), 'mcp-server': resolve(root, 'mcp/server.mjs') },
        // zod's sources carry comments Rollup cannot place ("contains an
        // annotation that Rollup cannot interpret"); harmless, so not shown.
        onwarn(warning, warn) {
          if (warning.code === 'INVALID_ANNOTATION' && /node_modules/.test(warning.id || '')) return;
          warn(warning);
        },
      },
    },
  },
  preload: {
    build: {
      rollupOptions: { input: { index: resolve(root, 'preload.js') } },
    },
  },
  renderer: {
    root,
    plugins: [excalidrawFonts(), devInlineStyles()],
    build: {
      // Fonts stay files (KaTeX has small ones): font-src allows 'self', not data:.
      assetsInlineLimit: (file) => (/\.(woff2?|ttf)$/i.test(file) ? false : undefined),
      rollupOptions: {
        input: {
          index: resolve(root, 'index.html'),
          export: resolve(root, 'src/export.html'),
          sandbox: resolve(root, 'src/sandbox.html'),
        },
        // Excalidraw's dependencies mark themselves "use client" (React server
        // components); meaningless in a bundle, so not shown.
        onwarn(warning, warn) {
          if (warning.code === 'MODULE_LEVEL_DIRECTIVE') return;
          warn(warning);
        },
      },
    },
  },
});
