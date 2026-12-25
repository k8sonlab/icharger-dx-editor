import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

/** "0.1.0" on main, "0.1.0-test-1a2b3c4" (short commit) on any other branch. Release builds pass APP_VERSION. */
function appVersion(): string {
  if (process.env['APP_VERSION']) return process.env['APP_VERSION'];
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    const branch = process.env['GITHUB_REF_NAME'] || git('rev-parse', '--abbrev-ref', 'HEAD');
    return branch === 'main' ? version : `${version}-test-${git('rev-parse', '--short=7', 'HEAD')}`;
  } catch {
    return version; // no git here, for example in a downloaded source zip
  }
}

// The published page may load its own files, plus the visit counter's image on the pages that count (web/count.ts).
// connect-src 'none' and form-action 'none' stay, which backs up the "files are never uploaded" promise.
const csp = (images: string) => `default-src 'none'; script-src 'self'; style-src 'self'; img-src ${images}; connect-src 'none'; form-action 'none'; base-uri 'none'`;
const COUNTER = 'https://k8sonlab.goatcounter.com/count';

export default defineConfig({
  plugins: [{
    name: 'csp',
    apply: 'build',
    transformIndexHtml: (_html, { path }) => {
      const content = csp(path.endsWith('capture.html') ? "'self'" : `'self' ${COUNTER}`);
      return [{ tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content }, injectTo: 'head-prepend' }];
    },
  }],
  root: 'web',
  base: './', // relative URLs, so the build works at any path (GitHub Pages, a sub-path, a container)
  define: { __APP_VERSION__: JSON.stringify(appVersion()) },
  build: {
    outDir: '../dist', emptyOutDir: true, target: 'es2022', modulePreload: { polyfill: false },
    rolldownOptions: { input: ['index', 'help', 'capture'].map((page) => fileURLToPath(new URL(`./web/${page}.html`, import.meta.url))) },
  },
});
