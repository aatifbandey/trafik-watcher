// Checks that the dashboard's static route resolves, using the same path math
// and serveStatic options as index.ts, without binding a port. Run with `pnpm --filter web-api test`.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';

let pass = 0;
let fail = 0;
function ok(name: string, got: boolean, detail = '') {
  if (got) { pass += 1; console.log(`  PASS  ${name}`); }
  else { fail += 1; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}

// Same resolution as index.ts, which sits beside this file.
const dashboardDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../web-dashboard/dist',
);

console.log(`\ndist: ${dashboardDir}`);
ok('dist/index.html exists', existsSync(path.join(dashboardDir, 'index.html')));
console.log(`cwd:  ${process.cwd()}`);

const root = path.relative(process.cwd(), dashboardDir);
console.log(`root: ${root}\n`);

const app = new Hono();
app.get('/dashboard', (ctx) => ctx.redirect('/dashboard/'));
app.use(
  '/dashboard/*',
  serveStatic({
    root,
    rewriteRequestPath: (requestPath) => requestPath.replace(/^\/dashboard/, '') || '/',
  }),
);
app.get('/health', (ctx) => ctx.json({ status: 'ok' }));

const indexHtml = await app.fetch(new Request('http://x/dashboard/'));
ok('GET /dashboard/ is 200', indexHtml.status === 200, `got ${indexHtml.status}`);

const body = await indexHtml.text();
ok('it is the dashboard HTML', body.includes('<div id="root">'));
ok('robots noindex survived the build', body.includes('noindex'));

// Asset paths must be relative, or the HTML asks the domain root for them and the
// sub-path mount breaks.
const assetMatch = body.match(/(?:src|href)="(\.\/assets\/[^"]+)"/);
ok('assets are referenced relatively', assetMatch !== null, 'no ./assets/ reference found');

if (assetMatch) {
  const assetPath = assetMatch[1].replace(/^\./, '');
  const asset = await app.fetch(new Request(`http://x/dashboard${assetPath}`));
  ok(`GET /dashboard${assetPath} is 200`, asset.status === 200, `got ${asset.status}`);
  ok(
    'asset is served with a sensible content type',
    /javascript|css/.test(asset.headers.get('content-type') ?? ''),
    asset.headers.get('content-type') ?? 'none',
  );
}

const redirect = await app.fetch(new Request('http://x/dashboard'));
ok('GET /dashboard redirects', redirect.status === 302, `got ${redirect.status}`);
ok('…to /dashboard/', redirect.headers.get('location') === '/dashboard/');

// The static mount must not swallow anything outside its prefix.
const health = await app.fetch(new Request('http://x/health'));
ok('/health still works alongside the static mount', health.status === 200);

// Path traversal: serveStatic must not hand out files above its root.
const traversal = await app.fetch(new Request('http://x/dashboard/../../../package.json'));
ok(
  'traversal above the root is refused',
  traversal.status !== 200 || !(await traversal.text()).includes('"name"'),
  `got ${traversal.status}`,
);

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
