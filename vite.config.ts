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
  define: { __APP_VERSION__: JSON.stringify(appVersion()) },
  build: {
    outDir: '../dist', emptyOutDir: true, target: 'es2022', modulePreload: { polyfill: false },
    rolldownOptions: { input: ['index', 'help', 'capture'].map((page) => fileURLToPath(new URL(`./web/${page}.html`, import.meta.url))) },
  },
});
