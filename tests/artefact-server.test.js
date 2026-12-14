// End-to-end HTTP tests: a real server on a free port serving artefacts made by the real store.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'artefact-http-'));
const OWNER = '2001';
const SUBDOMAIN_TEMPLATE = 'https://{slug}.apps.example.test';
process.env.ARTEFACTS_DIR = path.join(SANDBOX, 'artefacts');
process.env.DB_PATH = path.join(SANDBOX, 'test.sqlite');
process.env.ARTEFACT_BASE_URL = 'https://apps.example.test';

const { default: db } = await import('../src/database.js');
const store = await import('../src/artefacts.js');
const cfg = await import('../src/artefact-config.js');
const { createArtefactApp, startArtefactServer, routeRequest, slugFromHost } = await import('../src/artefact-server.js');

const APP_HTML = '<!doctype html><title>Cube</title><canvas id="c"></canvas><script src="js/app.js"></script>';
const APP_JS = 'document.title = "loaded";';
const SECRET = 'TOP-SECRET-OUTSIDE-APPS';

let server;
let subdomainServer;
let slug;
let baseOptions;
let subdomainOptions;

// Sends the request path exactly as given (no client-side normalisation), like curl --path-as-is.
function request({ target, method = 'GET', host, options = baseOptions, headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ ...options, path: target, method, headers: { ...(host ? { Host: host } : {}), ...headers } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

const listenOnFreePort = app => new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });

before(async () => {
  await db.initialize();
  ({ slug } = await store.createArtefact({
    title: 'Server Cube', creatorId: OWNER,
    files: { 'index.html': APP_HTML, 'js/app.js': APP_JS, 'data.json': '{"ok":true}', 'logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') },
  }));
  fs.writeFileSync(path.join(SANDBOX, 'secret.txt'), SECRET);
  fs.writeFileSync(path.join(cfg.APPS_DIR, slug, '.env'), 'API_KEY=leak');
  fs.symlinkSync(path.join(SANDBOX, 'secret.txt'), path.join(cfg.APPS_DIR, slug, 'leak.txt'));
  fs.symlinkSync(SANDBOX, path.join(cfg.APPS_DIR, slug, 'linkdir'));
  server = await listenOnFreePort(createArtefactApp());
  subdomainServer = await listenOnFreePort(createArtefactApp(SUBDOMAIN_TEMPLATE));
  baseOptions = { host: '127.0.0.1', port: server.address().port };
  subdomainOptions = { host: '127.0.0.1', port: subdomainServer.address().port };
  console.log(`servers on ports ${baseOptions.port} and ${subdomainOptions.port}, slug ${slug}`);
});

after(async () => {
  await Promise.all([server, subdomainServer].map(s => new Promise(resolve => s.close(resolve))));
});

test('slugFromHost: extracts slug from template hosts only', () => {
  assert.equal(slugFromHost('my-app-abc123.apps.example.test', SUBDOMAIN_TEMPLATE), 'my-app-abc123');
  assert.equal(slugFromHost('MY-APP.apps.example.test', SUBDOMAIN_TEMPLATE), 'my-app', 'host matching is case-insensitive');
  assert.equal(slugFromHost('apps.example.test', SUBDOMAIN_TEMPLATE), null, 'bare apex is not an app');
  assert.equal(slugFromHost('a.b.apps.example.test', SUBDOMAIN_TEMPLATE), null, 'nested labels are not a slug');
  assert.equal(slugFromHost('evil.com', SUBDOMAIN_TEMPLATE), null);
  assert.equal(slugFromHost('xapps.example.test', SUBDOMAIN_TEMPLATE), null);
  assert.equal(slugFromHost('my-app.apps.example.test', 'https://apps.example.test'), null, 'path mode ignores Host');
  assert.equal(slugFromHost(undefined, SUBDOMAIN_TEMPLATE), null);
});

test('routeRequest: path mode, subdomain mode and non-artefact URLs', () => {
  const base = 'https://apps.example.test';
  assert.deepEqual(routeRequest('/a/my-app/', 'h', base), { slug: 'my-app', rawPath: '' });
  assert.deepEqual(routeRequest('/a/my-app/js/x.js', 'h', base), { slug: 'my-app', rawPath: 'js/x.js' });
  assert.deepEqual(routeRequest('/a/my-app', 'h', base), { slug: 'my-app', redirectTo: '/a/my-app/' });
  assert.equal(routeRequest('/', 'h', base), null);
  assert.equal(routeRequest('/email/inbound', 'h', base), null);
  assert.equal(routeRequest('/b/my-app/', 'h', base), null);
  assert.deepEqual(routeRequest('/js/x.js', 'my-app.apps.example.test', SUBDOMAIN_TEMPLATE), { slug: 'my-app', rawPath: 'js/x.js' });
  assert.deepEqual(routeRequest('/', 'my-app.apps.example.test', SUBDOMAIN_TEMPLATE), { slug: 'my-app', rawPath: '' });
});

test('GET /a/<slug>/ serves index.html with the full security header set', async () => {
  const res = await request({ target: `/a/${slug}/` });
  console.log('status', res.status, 'headers', res.headers);
  assert.equal(res.status, 200);
  assert.equal(res.body.toString(), APP_HTML);
  assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.headers['referrer-policy'], 'no-referrer');
  assert.equal(res.headers['cache-control'], 'no-cache');
  assert.equal(res.headers['x-powered-by'], undefined, 'no framework fingerprint');
  assert.equal(res.headers['set-cookie'], undefined, 'never any cookies');
  assert.equal(res.headers['access-control-allow-origin'], '*');
  assert.equal(Number(res.headers['content-length']), Buffer.byteLength(APP_HTML));
});

test('CSP: sandboxed without allow-same-origin, no forms/frames/objects, CDN allowlist only, inline + wasm allowed', async () => {
  const { headers } = await request({ target: `/a/${slug}/` });
  const csp = headers['content-security-policy'];
  console.log('CSP:', csp);
  const directive = name => csp.split('; ').find(d => d.startsWith(`${name} `)) ?? assert.fail(`missing directive ${name}`);
  assert.match(directive('default-src'), /'none'/);
  assert.match(directive('sandbox'), /allow-scripts/);
  assert.doesNotMatch(directive('sandbox'), /allow-same-origin|allow-top-navigation|allow-popups|allow-forms|allow-downloads/);
  assert.match(directive('script-src'), /'unsafe-inline'/);
  assert.match(directive('script-src'), /'wasm-unsafe-eval'/);
  assert.doesNotMatch(csp, /unsafe-eval(?!')/);
  for (const host of cfg.CDN_ALLOWLIST) assert.match(directive('script-src'), new RegExp(`https://${host.replace(/\./g, '\\.')}`));
  assert.doesNotMatch(csp, /\*/, 'no wildcard sources');
  assert.match(directive('form-action'), /'none'/);
  assert.match(directive('frame-src'), /'none'/);
  assert.match(directive('object-src'), /'none'/);
  assert.match(directive('base-uri'), /'none'/);
  assert.equal(cfg.SECURITY_HEADERS['Content-Security-Policy'], csp, 'served CSP equals the configured one');
});

test('static assets get the right content types, and binary files are byte-exact', async () => {
  const js = await request({ target: `/a/${slug}/js/app.js` });
  assert.equal(js.status, 200);
  assert.equal(js.headers['content-type'], 'text/javascript; charset=utf-8');
  assert.equal(js.body.toString(), APP_JS);
  assert.equal((await request({ target: `/a/${slug}/data.json` })).headers['content-type'], 'application/json; charset=utf-8');
  const png = await request({ target: `/a/${slug}/logo.png` });
  assert.equal(png.headers['content-type'], 'image/png');
  assert.deepEqual(png.body, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  assert.ok(png.headers['content-security-policy'], 'CSP on every response, not only html');
});

test('HEAD returns headers without a body; other methods get 405', async () => {
  const head = await request({ target: `/a/${slug}/`, method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(Number(head.headers['content-length']), Buffer.byteLength(APP_HTML));
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    const res = await request({ target: `/a/${slug}/`, method });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.allow, 'GET, HEAD');
  }
});

test('redirects /a/<slug> to /a/<slug>/ so relative asset URLs resolve', async () => {
  const res = await request({ target: `/a/${slug}` });
  assert.equal(res.status, 301);
  assert.equal(res.headers.location, `/a/${slug}/`);
});

test('unknown slug, unknown file, root and foreign routes (e.g. /email/inbound) are 404 without leaking details', async () => {
  for (const target of ['/', '/a/', '/a/ghost-000000/', `/a/${slug}/missing.js`, '/email/inbound', '/healthz', '/database.sqlite', '/.env', '/package.json']) {
    const res = await request({ target });
    console.log(`  ${target} -> ${res.status} ${JSON.stringify(res.body.toString().slice(0, 40))}`);
    assert.equal(res.status, 404, target);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.ok(!/artefacts|\/Users|\/tmp|node_modules/.test(res.body.toString()), 'no filesystem paths in error bodies');
  }
});

test('no directory listings: directories without index.html are 404', async () => {
  for (const target of [`/a/${slug}/js`, `/a/${slug}/js/`, '/a/ghost-000000/js/']) {
    assert.equal((await request({ target })).status, 404, target);
  }
});

const TRAVERSAL_TARGETS = [
  ['plain ..', (s) => `/a/${s}/../../secret.txt`],
  ['deep ..', (s) => `/a/${s}/../../../../../../etc/passwd`],
  ['encoded dots', (s) => `/a/${s}/%2e%2e/%2e%2e/secret.txt`],
  ['encoded slash', (s) => `/a/${s}/..%2f..%2fsecret.txt`],
  ['double encoded', (s) => `/a/${s}/%252e%252e/%252e%252e/secret.txt`],
  ['backslash', (s) => `/a/${s}/..%5c..%5csecret.txt`],
  ['null byte', (s) => `/a/${s}/index.html%00.png`],
  ['malformed encoding', (s) => `/a/${s}/%E0%A4%A`],
  ['slug traversal', () => '/a/../secret.txt'],
  ['encoded slug traversal', () => '/a/%2e%2e/secret.txt'],
  ['dotfile', (s) => `/a/${s}/.env`],
  ['symlinked file', (s) => `/a/${s}/leak.txt`],
  ['file via symlinked dir', (s) => `/a/${s}/linkdir/secret.txt`],
  ['disallowed extension', (s) => `/a/${s}/run.sh`],
];

for (const [label, build] of TRAVERSAL_TARGETS) {
  test(`traversal blocked: ${label}`, async () => {
    const target = build(slug);
    const res = await request({ target });
    console.log(`  ${target} -> ${res.status}`);
    assert.ok([400, 404].includes(res.status), `${target} must be 400/404, got ${res.status}`);
    assert.ok(!res.body.toString().includes(SECRET) && !res.body.toString().includes('API_KEY'), 'secret content must never be served');
  });
}

test('subdomain mode: <slug>.apps host serves at /, other hosts and path form do not', async () => {
  const host = `${slug}.apps.example.test`;
  const index = await request({ target: '/', host, options: subdomainOptions });
  assert.equal(index.status, 200);
  assert.equal(index.body.toString(), APP_HTML);
  assert.equal((await request({ target: '/js/app.js', host, options: subdomainOptions })).body.toString(), APP_JS);
  assert.equal((await request({ target: '/../../secret.txt', host, options: subdomainOptions })).status, 400, 'traversal is rejected as an invalid path');
  assert.equal((await request({ target: '/', host: 'ghost-000000.apps.example.test', options: subdomainOptions })).status, 404);
  assert.equal((await request({ target: '/', host: 'evil.example', options: subdomainOptions })).status, 404);
});

test('soft-deleted artefacts stop being served immediately', async () => {
  const { slug: doomed } = await store.createArtefact({ title: 'Doomed', html: '<p>bye</p>', creatorId: OWNER });
  assert.equal((await request({ target: `/a/${doomed}/` })).status, 200);
  await store.deleteArtefact({ slug: doomed, userId: OWNER });
  assert.equal((await request({ target: `/a/${doomed}/` })).status, 404);
});

test('updates are visible on the next request (no stale cache headers)', async () => {
  const { slug: live } = await store.createArtefact({ title: 'Live', html: '<p>v1</p>', creatorId: OWNER });
  assert.equal((await request({ target: `/a/${live}/` })).body.toString(), '<p>v1</p>');
  await store.updateArtefact({ slug: live, userId: OWNER, html: '<p>v2</p>' });
  assert.equal((await request({ target: `/a/${live}/` })).body.toString(), '<p>v2</p>');
});

test('startArtefactServer: listens on the requested port and closes cleanly', async () => {
  const started = startArtefactServer(0);
  await new Promise(resolve => started.once('listening', resolve));
  const port = started.address().port;
  const res = await request({ target: `/a/${slug}/`, options: { host: '127.0.0.1', port } });
  assert.equal(res.status, 200);
  await new Promise(resolve => started.close(resolve));
});

test('startArtefactServer: a busy port is logged, not thrown (bot keeps running)', async () => {
  // Same bind address as startArtefactServer (all interfaces), otherwise the OS may allow both.
  const blocker = await new Promise(resolve => { const s = createArtefactApp().listen(0, () => resolve(s)); });
  const busyPort = blocker.address().port;
  const second = startArtefactServer(busyPort);
  await new Promise(resolve => second.once('error', resolve));
  assert.equal(second.listening, false);
  await new Promise(resolve => blocker.close(resolve));
});
