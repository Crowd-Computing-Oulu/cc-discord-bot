// Store + tool-layer tests against a real SQLite DB and real files in a temp dir.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'artefact-store-'));
const OWNER = '1001';
const OTHER_USER = '1002';
const ADMIN = '9999';
process.env.ARTEFACTS_DIR = path.join(SANDBOX, 'artefacts');
process.env.DB_PATH = path.join(SANDBOX, 'test.sqlite');
process.env.ARTEFACT_BASE_URL = 'https://apps.example.test';
process.env.ARTEFACT_ADMIN_USER_IDS = ADMIN;

const { default: db } = await import('../src/database.js');
const store = await import('../src/artefacts.js');
const cfg = await import('../src/artefact-config.js');
const errors = await import('../src/artefact-errors.js');
const { executeTool } = await import('../src/tools.js');

const HTML = '<!doctype html><title>Cube</title><canvas id=c></canvas><script>document.title="ok"</script>';
const create = (overrides = {}) => store.createArtefact({ title: 'Spinning Cube', html: HTML, creatorId: OWNER, channelId: 'chan-1', ...overrides });
const read = (slug, file) => fs.readFileSync(path.join(cfg.APPS_DIR, slug, file), 'utf8');

before(async () => { await db.initialize(); });

test('slugify: lowercases, strips symbols/accents, falls back for empty titles', () => {
  assert.equal(store.slugify('Spinning Cube!!'), 'spinning-cube');
  assert.equal(store.slugify('Ünïcode  Tïtle'), 'unicode-title');
  assert.equal(store.slugify('!!!'), cfg.FALLBACK_SLUG_BASE);
  assert.ok(store.slugify('x'.repeat(200)).length <= cfg.SLUG_BASE_MAX_LENGTH);
  assert.ok(!store.slugify('a'.repeat(cfg.SLUG_BASE_MAX_LENGTH - 1) + ' b').endsWith('-'), 'no trailing hyphen after truncation');
});

test('assertValidSlug: accepts generated slugs, rejects traversal and junk', () => {
  assert.doesNotThrow(() => store.assertValidSlug('spinning-cube-a1b2c3'));
  for (const bad of ['../x', 'a/b', 'A', '-a', 'a-', 'a--b', '', 'a'.repeat(cfg.SLUG_MAX_LENGTH + 1), null, undefined, '..']) {
    assert.throws(() => store.assertValidSlug(bad), errors.InvalidInputError, `slug ${JSON.stringify(bad)}`);
  }
});

test('artefactUrl: path mode under the configured base URL', () => {
  assert.equal(store.artefactUrl('abc-123'), 'https://apps.example.test/a/abc-123/');
});

test('isPubliclyReachable: false only for localhost bases (configured base is public here)', () => {
  assert.equal(store.isPubliclyReachable(), true);
});

test('createArtefact: writes files, stores metadata, returns url', async () => {
  const result = await create({ description: 'A cube', html: undefined, files: { 'index.html': HTML, 'js/app.js': 'let a = 1;' } });
  console.log('created:', result);
  assert.match(result.slug, /^spinning-cube-[0-9a-f]{6}$/);
  assert.equal(result.url, `https://apps.example.test/a/${result.slug}/`);
  assert.deepEqual(result.files.sort(), ['index.html', 'js/app.js']);
  assert.equal(read(result.slug, 'js/app.js'), 'let a = 1;');
  const row = await db.Artefact.findByPk(result.slug);
  assert.equal(row.creatorId, OWNER);
  assert.equal(row.channelId, 'chan-1');
  assert.equal(row.description, 'A cube');
  assert.equal(row.deletedAt, null);
});

test('createArtefact: two artefacts with the same title get distinct slugs', async () => {
  const [a, b] = [await create(), await create()];
  assert.notEqual(a.slug, b.slug);
});

test('createArtefact: typed errors for every invalid input, nothing written or stored', async () => {
  const before = fs.existsSync(cfg.APPS_DIR) ? fs.readdirSync(cfg.APPS_DIR).length : 0;
  const rowsBefore = await db.Artefact.count();
  const cases = [
    [{ creatorId: undefined }, errors.NotOwnerError],
    [{ title: '   ' }, errors.InvalidInputError],
    [{ title: 'x'.repeat(cfg.MAX_TITLE_LENGTH + 1) }, errors.LimitExceededError],
    [{ description: 'x'.repeat(cfg.MAX_DESCRIPTION_LENGTH + 1) }, errors.LimitExceededError],
    [{ html: undefined, files: { 'a.js': 'x' } }, errors.InvalidInputError],                       // no index.html
    [{ html: undefined, files: { 'index.html': HTML, '../escape.html': 'x' } }, errors.InvalidPathError],
    [{ html: undefined, files: { 'index.html': HTML, 'evil.php': 'x' } }, errors.DisallowedExtensionError],
    [{ html: '<input type=password>' }, errors.ForbiddenContentError],
    [{ html: 'x'.repeat(cfg.MAX_FILE_BYTES + 1) }, errors.LimitExceededError],
  ];
  for (const [overrides, ErrorType] of cases) {
    await assert.rejects(create(overrides), error => {
      console.log(`  ${JSON.stringify(overrides).slice(0, 60)} -> ${error.name}: ${error.message.slice(0, 90)}`);
      return error instanceof ErrorType;
    });
  }
  assert.equal(await db.Artefact.count(), rowsBefore, 'no DB rows for rejected artefacts');
  assert.equal(fs.readdirSync(cfg.APPS_DIR).length, before, 'no directories for rejected artefacts');
});

test('createArtefact: total size and file count limits are enforced across files', async () => {
  const chunk = 'a'.repeat(cfg.MAX_FILE_BYTES);
  const tooBig = { 'index.html': HTML };
  for (let i = 0; i <= cfg.MAX_TOTAL_BYTES / cfg.MAX_FILE_BYTES; i++) tooBig[`c${i}.txt`] = chunk;
  await assert.rejects(create({ html: undefined, files: tooBig }), /byte limit|file limit/);
  const tooMany = { 'index.html': HTML };
  for (let i = 0; i < cfg.MAX_FILES; i++) tooMany[`f${i}.txt`] = 'x';
  await assert.rejects(create({ html: undefined, files: tooMany }), /file limit/);
});

test('createArtefact: per-user artefact limit blocks the next one but not other users', async () => {
  const hoarder = 'hoarder-user';
  for (let i = 0; i < cfg.MAX_ARTEFACTS_PER_USER; i++) await create({ creatorId: hoarder });
  await assert.rejects(create({ creatorId: hoarder }), error => {
    console.log(`  -> ${error.name}: ${error.message}`);
    return error instanceof errors.LimitExceededError && /limit/.test(error.message);
  });
  await assert.doesNotReject(create({ creatorId: OTHER_USER }));
});

test('listArtefacts: lists active ones, mineOnly filters by creator', async () => {
  const mine = await create({ creatorId: 'lister-1', title: 'Mine' });
  const theirs = await create({ creatorId: 'lister-2', title: 'Theirs' });
  const all = (await store.listArtefacts({ userId: 'lister-1' })).map(a => a.slug);
  assert.ok(all.includes(mine.slug) && all.includes(theirs.slug));
  const onlyMine = await store.listArtefacts({ userId: 'lister-1', mineOnly: true });
  console.log('mine only:', onlyMine);
  assert.deepEqual(onlyMine.map(a => a.slug), [mine.slug]);
  assert.equal(onlyMine[0].url, store.artefactUrl(mine.slug));
});

test('getArtefactUrl: returns url, errors specifically for unknown/invalid slugs', async () => {
  const { slug } = await create({ title: 'Url Test' });
  const found = await store.getArtefactUrl({ slug });
  assert.equal(found.url, store.artefactUrl(slug));
  assert.equal(found.title, 'Url Test');
  await assert.rejects(store.getArtefactUrl({ slug: 'nope-000000' }), errors.ArtefactNotFoundError);
  await assert.rejects(store.getArtefactUrl({ slug: '../x' }), errors.InvalidInputError);
});

test('updateArtefact: replaces and adds files, bumps updatedAt, keeps others', async () => {
  const { slug } = await create({ html: undefined, files: { 'index.html': HTML, 'keep.txt': 'keep me' } });
  const rowBefore = await db.Artefact.findByPk(slug);
  await new Promise(resolve => setTimeout(resolve, 15));
  const result = await store.updateArtefact({ slug, userId: OWNER, html: '<h1>v2</h1>', files: { 'new.css': 'body{}' }, title: 'Cube v2' });
  console.log('updated:', result);
  assert.deepEqual(result.updated_files.sort(), ['index.html', 'new.css']);
  assert.equal(result.total_files, 3);
  assert.equal(read(slug, 'index.html'), '<h1>v2</h1>');
  assert.equal(read(slug, 'keep.txt'), 'keep me');
  const rowAfter = await db.Artefact.findByPk(slug);
  assert.equal(rowAfter.title, 'Cube v2');
  assert.ok(rowAfter.updatedAt > rowBefore.updatedAt, 'updatedAt must advance');
});

test('updateArtefact: targeted edit replaces exactly one occurrence', async () => {
  const { slug } = await create({ html: '<p>speed = 1</p><p>other</p>' });
  await store.updateArtefact({ slug, userId: OWNER, edits: [{ path: 'index.html', find: 'speed = 1', replace: 'speed = 5' }] });
  assert.equal(read(slug, 'index.html'), '<p>speed = 5</p><p>other</p>');
});

test('updateArtefact: edit with $ patterns in replacement is inserted literally', async () => {
  const { slug } = await create({ html: '<p>price</p>' });
  await store.updateArtefact({ slug, userId: OWNER, edits: [{ path: 'index.html', find: 'price', replace: "$& $1 $'" }] });
  assert.equal(read(slug, 'index.html'), "<p>$& $1 $'</p>");
});

test('updateArtefact: edit rejects zero or multiple matches and leaves the file untouched', async () => {
  const { slug } = await create({ html: '<p>a</p><p>a</p>' });
  for (const find of ['missing', 'a']) {
    await assert.rejects(store.updateArtefact({ slug, userId: OWNER, edits: [{ path: 'index.html', find, replace: 'b' }] }), error => {
      console.log(`  find=${find} -> ${error.name}: ${error.message}`);
      return error instanceof errors.InvalidInputError && /exactly 1 time/.test(error.message);
    });
  }
  assert.equal(read(slug, 'index.html'), '<p>a</p><p>a</p>');
});

test('updateArtefact: edits run on staged content from the same call, and results are re-validated', async () => {
  const { slug } = await create({});
  await store.updateArtefact({ slug, userId: OWNER, html: '<p>one</p>', edits: [{ path: 'index.html', find: 'one', replace: 'two' }] });
  assert.equal(read(slug, 'index.html'), '<p>two</p>');
  await assert.rejects(
    store.updateArtefact({ slug, userId: OWNER, edits: [{ path: 'index.html', find: 'two', replace: '<input type=password>' }] }),
    errors.ForbiddenContentError,
  );
  assert.equal(read(slug, 'index.html'), '<p>two</p>', 'forbidden edit must not be written');
});

test('updateArtefact: rejects edits on binary files, bad edit shapes, and empty updates', async () => {
  const { slug } = await create({});
  await assert.rejects(store.updateArtefact({ slug, userId: OWNER, edits: [{ path: 'a.png', find: 'x', replace: 'y' }] }), /binary/);
  await assert.rejects(store.updateArtefact({ slug, userId: OWNER, edits: [{ path: 'index.html', find: '', replace: 'y' }] }), errors.InvalidInputError);
  await assert.rejects(store.updateArtefact({ slug, userId: OWNER, edits: 'nope' }), errors.InvalidInputError);
  await assert.rejects(store.updateArtefact({ slug, userId: OWNER }), /Nothing to update/);
  await assert.rejects(store.updateArtefact({ slug, userId: OWNER, edits: [{ path: 'ghost.txt', find: 'x', replace: 'y' }] }), errors.ArtefactNotFoundError);
});

test('updateArtefact: enforces total limits including existing files', async () => {
  const { slug } = await create({ html: undefined, files: { 'index.html': HTML, 'a.txt': 'a'.repeat(cfg.MAX_FILE_BYTES) } });
  const files = {};
  for (let i = 0; i < cfg.MAX_TOTAL_BYTES / cfg.MAX_FILE_BYTES; i++) files[`more${i}.txt`] = 'b'.repeat(cfg.MAX_FILE_BYTES);
  await assert.rejects(store.updateArtefact({ slug, userId: OWNER, files }), errors.LimitExceededError);
  assert.equal(fs.existsSync(path.join(cfg.APPS_DIR, slug, 'more0.txt')), false, 'rejected update must not write partial files');
});

test('updateArtefact / deleteArtefact: only creator or admin; others get NotOwnerError', async () => {
  const { slug } = await create({});
  await assert.rejects(store.updateArtefact({ slug, userId: OTHER_USER, html: '<p>hijack</p>' }), errors.NotOwnerError);
  await assert.rejects(store.deleteArtefact({ slug, userId: OTHER_USER }), errors.NotOwnerError);
  await assert.rejects(store.deleteArtefact({ slug, userId: undefined }), errors.NotOwnerError);
  assert.equal(read(slug, 'index.html'), HTML, 'unauthorised update must not change files');
  await assert.doesNotReject(store.updateArtefact({ slug, userId: ADMIN, html: '<p>admin edit</p>' }));
  assert.equal(read(slug, 'index.html'), '<p>admin edit</p>');
});

test('deleteArtefact: soft-deletes - moved to trash, hidden from list/url/update, slug stays reserved', async () => {
  const { slug } = await create({ html: undefined, files: { 'index.html': HTML, 'data.json': '{"a":1}' } });
  const result = await store.deleteArtefact({ slug, userId: OWNER });
  console.log('deleted:', result);
  assert.equal(result.deleted, true);
  assert.equal(fs.existsSync(path.join(cfg.APPS_DIR, slug)), false, 'no longer in served dir');
  assert.equal(fs.readFileSync(path.join(cfg.TRASH_DIR, result.moved_to_trash, 'data.json'), 'utf8'), '{"a":1}', 'files preserved in trash');
  const row = await db.Artefact.findByPk(slug);
  assert.ok(row.deletedAt instanceof Date, 'row kept with deletedAt set');
  assert.ok(!(await store.listArtefacts({ userId: OWNER })).some(a => a.slug === slug));
  await assert.rejects(store.getArtefactUrl({ slug }), errors.ArtefactNotFoundError);
  await assert.rejects(store.updateArtefact({ slug, userId: OWNER, html: 'x' }), errors.ArtefactNotFoundError);
  await assert.rejects(store.deleteArtefact({ slug, userId: OWNER }), errors.ArtefactNotFoundError);
});

test('deleteArtefact: deleting frees the per-user quota', async () => {
  const user = 'quota-user';
  const slugs = [];
  for (let i = 0; i < cfg.MAX_ARTEFACTS_PER_USER; i++) slugs.push((await create({ creatorId: user })).slug);
  await assert.rejects(create({ creatorId: user }), errors.LimitExceededError);
  await store.deleteArtefact({ slug: slugs[0], userId: user });
  await assert.doesNotReject(create({ creatorId: user }));
});

test('listArtefactFiles: reports nested files with byte sizes, ignores symlinks', async () => {
  const { slug } = await create({ html: undefined, files: { 'index.html': HTML, 'a/b/c.js': 'abc' } });
  fs.symlinkSync('/etc/hosts', path.join(cfg.APPS_DIR, slug, 'link.txt'));
  const files = store.listArtefactFiles(slug);
  console.log('files:', [...files]);
  assert.equal(files.get('a/b/c.js'), 3);
  assert.equal(files.get('index.html'), Buffer.byteLength(HTML));
  assert.equal(files.has('link.txt'), false);
  assert.equal(store.listArtefactFiles('missing-000000').size, 0);
});

test('resolveArtefactFile: resolves index for "" and trailing slash, nested files, and returns real paths', async () => {
  const { slug } = await create({ html: undefined, files: { 'index.html': HTML, 'js/app.js': 'x', 'sub/index.html': '<p>sub</p>' } });
  const root = fs.realpathSync(path.join(cfg.APPS_DIR, slug));
  assert.equal(store.resolveArtefactFile(slug, ''), path.join(root, 'index.html'));
  assert.equal(store.resolveArtefactFile(slug, 'js/app.js'), path.join(root, 'js', 'app.js'));
  assert.equal(store.resolveArtefactFile(slug, 'sub/'), path.join(root, 'sub', 'index.html'));
});

test('resolveArtefactFile: traversal attempts, symlinks and disallowed files are rejected with specific errors', async () => {
  const { slug } = await create({ html: undefined, files: { 'index.html': HTML, 'ok.txt': 'ok' } });
  const other = await create({ html: '<p>other app</p>' });
  fs.writeFileSync(path.join(SANDBOX, 'outside.txt'), 'TOP SECRET');
  fs.symlinkSync(path.join(SANDBOX, 'outside.txt'), path.join(cfg.APPS_DIR, slug, 'leak.txt'));
  fs.symlinkSync(SANDBOX, path.join(cfg.APPS_DIR, slug, 'linkdir'));
  fs.writeFileSync(path.join(cfg.APPS_DIR, slug, '.env'), 'SECRET=1');
  fs.writeFileSync(path.join(cfg.APPS_DIR, slug, 'run.sh'), 'echo hi');

  const attempts = [
    ['../' + other.slug + '/index.html', errors.InvalidPathError, 'sibling artefact via ..'],
    ['../../../../etc/passwd', errors.InvalidPathError, 'deep traversal'],
    ['..%2f..%2fetc/passwd', errors.InvalidPathError, 'encoded slash left undecoded'],
    ['%2e%2e/index.html', errors.InvalidPathError, 'encoded dots left undecoded'],
    ['/etc/passwd', errors.InvalidPathError, 'absolute path'],
    ['a\\..\\b.txt', errors.InvalidPathError, 'backslashes'],
    ['ok.txt\0.png', errors.InvalidPathError, 'null byte'],
    ['.env', errors.InvalidPathError, 'dotfile'],
    ['leak.txt', errors.InvalidPathError, 'symlink to file outside'],
    ['linkdir/outside.txt', errors.InvalidPathError, 'file through symlinked directory'],
    ['run.sh', errors.DisallowedExtensionError, 'extension not allowed even if present on disk'],
    ['missing.txt', errors.ArtefactNotFoundError, 'plain missing file'],
    ['ok.txt/extra.txt', errors.ArtefactNotFoundError, 'file used as directory'],
  ];
  for (const [requestPath, ErrorType, label] of attempts) {
    assert.throws(() => store.resolveArtefactFile(slug, requestPath), error => {
      console.log(`  ${label}: ${JSON.stringify(requestPath)} -> ${error.name}`);
      return error instanceof ErrorType;
    }, label);
  }
  assert.throws(() => store.resolveArtefactFile('../' + slug, 'index.html'), errors.InvalidInputError, 'traversal via slug');
  assert.throws(() => store.resolveArtefactFile('ghost-000000', ''), errors.ArtefactNotFoundError);
});

test('resolveArtefactFile: slug directory that is itself a symlink is refused', async () => {
  const { slug } = await create({});
  const decoy = path.join(SANDBOX, 'decoy');
  fs.mkdirSync(decoy);
  fs.writeFileSync(path.join(decoy, 'index.html'), 'decoy');
  fs.symlinkSync(decoy, path.join(cfg.APPS_DIR, 'linked-000000'));
  assert.throws(() => store.resolveArtefactFile('linked-000000', ''), errors.InvalidPathError);
  assert.ok(store.resolveArtefactFile(slug, ''), 'real artefacts still resolve');
});

// ─── Tool layer (executeTool) ─────────────────────────────────────────────────

test('executeTool: create/get/list/update/delete artefact round trip through the real tool dispatcher', async () => {
  const created = await executeTool('create_artefact', { title: 'Tool Demo', html: HTML, channel_id: 'c1' }, null, OWNER);
  console.log('create_artefact ->', created);
  assert.equal(created.success, true);
  const { slug } = created;

  assert.equal((await executeTool('get_artefact_url', { slug }, null, OTHER_USER)).url, created.url);
  const listed = await executeTool('list_artefacts', { mine_only: true }, null, OWNER);
  assert.ok(listed.artefacts.some(a => a.slug === slug));
  const notMine = await executeTool('list_artefacts', { mine_only: true }, null, 'nobody');
  assert.deepEqual(notMine.artefacts, []);

  const updated = await executeTool('update_artefact', { slug, edits: [{ path: 'index.html', find: 'Cube', replace: 'Sphere' }] }, null, OWNER);
  assert.equal(updated.success, true);
  assert.match(read(slug, 'index.html'), /Sphere/);

  const denied = await executeTool('delete_artefact', { slug }, null, OTHER_USER);
  assert.equal(denied.code, 'not_owner');
  const deleted = await executeTool('delete_artefact', { slug }, null, OWNER);
  assert.equal(deleted.success, true);
});

test('executeTool: ArtefactErrors become { error, code } results; the requester id cannot be spoofed via args', async () => {
  const bad = await executeTool('create_artefact', { title: 'Phish', html: '<input type="password">' }, null, OWNER);
  console.log('rejected ->', bad);
  assert.equal(bad.code, 'forbidden_content');
  assert.match(bad.error, /password/);

  const created = await executeTool('create_artefact', { title: 'Spoof', html: HTML, creatorId: ADMIN, creator_id: ADMIN, user_id: ADMIN }, null, OWNER);
  assert.equal((await db.Artefact.findByPk(created.slug)).creatorId, OWNER, 'creator always comes from the requesting user');
  const spoofDelete = await executeTool('delete_artefact', { slug: created.slug, user_id: OWNER, userId: OWNER }, null, OTHER_USER);
  assert.equal(spoofDelete.code, 'not_owner');

  const unknown = await executeTool('get_artefact_url', { slug: 'ghost-abcdef' }, null, OWNER);
  assert.equal(unknown.code, 'not_found');
  const noUser = await executeTool('create_artefact', { title: 'Anon', html: HTML }, null, null);
  assert.equal(noUser.code, 'not_owner');
});

test('executeTool: announce_channel_id posts an embed with the link via the shared post_embed path', async () => {
  const sent = [];
  const fakeClient = { channels: { fetch: async id => ({ isTextBased: () => true, send: async payload => sent.push({ id, payload }) }) } };
  const created = await executeTool('create_artefact', { title: 'Announced', description: 'Look!', html: HTML, announce_channel_id: 'chan-9' }, fakeClient, OWNER);
  assert.equal(created.announced, true);
  assert.equal(sent.length, 1);
  const embed = sent[0].payload.embeds[0].toJSON();
  console.log('embed:', embed);
  assert.equal(embed.url, created.url);
  assert.match(embed.title, /Announced/);
  assert.equal(embed.description, 'Look!');

  const again = await executeTool('get_artefact_url', { slug: created.slug, announce_channel_id: 'chan-9' }, fakeClient, OTHER_USER);
  assert.equal(again.announced, true);
  assert.equal(sent.length, 2);
});

test('executeTool: artefact tool definitions carry the Sissy guidance and required fields', async () => {
  const { toolDefinitions } = await import('../src/tools.js');
  const byName = Object.fromEntries(toolDefinitions.map(t => [t.function.name, t.function]));
  for (const name of ['create_artefact', 'update_artefact', 'list_artefacts', 'get_artefact_url', 'delete_artefact']) {
    assert.ok(byName[name], `${name} must be registered`);
  }
  const description = byName.create_artefact.description;
  for (const needle of ['WebGPU', 'WebGL', 'cdn.jsdelivr.net', 'password', 'crypto miners', 'phishing', 'publicly_reachable']) {
    assert.ok(description.includes(needle), `create_artefact description should mention ${needle}`);
  }
});
