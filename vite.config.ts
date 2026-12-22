import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

// The published page may load its own files and nothing else. connect-src 'none' means the browser
// itself blocks any attempt to send data, which backs up the "never uploaded" promise.
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'none'; form-action 'none'; base-uri 'none'";

export default defineConfig({
  plugins: [{
    name: 'csp',
    apply: 'build',
    transformIndexHtml: () => [{ tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: CSP }, injectTo: 'head-prepend' }],
  }],
  root: 'web',
  base: './', // relative URLs, so the build works at any path (GitHub Pages, a sub-path, a container)
  define: { __APP_VERSION__: JSON.stringify(process.env['APP_VERSION'] || version) },
  build: { outDir: '../dist', emptyOutDir: true, target: 'es2022', modulePreload: { polyfill: false } },
});
