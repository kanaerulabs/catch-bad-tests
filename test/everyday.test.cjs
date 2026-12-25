'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { test } = require('node:test');
const { audit, inProject, run } = require('./helpers.cjs');

/** What zero-assertion says of each body: 'found', 'unclear' or 'fine'. */
function verdicts(file, bodies) {
  return bodies.map((body) => {
    const result = audit({ [file]: body }, '--rule', 'zero-assertion');
    assert.deepEqual(result.problems, []);
    return result.findings.length ? 'found' : result.unclear.length ? 'unclear' : 'fine';
  });
}

test('fail() in the branch that must not run is an assertion', () => {
  assert.deepEqual(verdicts('a.test.js', [
    "it('x', () => { try { load(); } catch (e) { expect.fail('raised'); } });",
    "it('x', () => { try { load(); } catch (e) { fail('raised'); } });",
    "it('x', () => { try { load(); } catch (e) { log(e); } });",
    "const fail = () => {};\nit('x', () => { fail('raised'); });",
  ]), ['fine', 'fine', 'found', 'found']);
  assert.deepEqual(verdicts('test_a.py', [
    'class T(TestCase):\n    def test_x(self):\n        try:\n            load()\n        except ValueError:\n            self.fail("raised")\n',
  ]), ['fine']);
});

test('an expect made from expect is one too', () => {
  assert.deepEqual(verdicts('a.test.js', [
    "const softly = expect.configure({ soft: true });\nit('x', () => { softly(load()).toBe(1); });",
    "const softly = expect.configure({ soft: true });\nit('x', () => { softly(load()); });",
  ]), ['fine', 'found']);
});

test('a Cypress query that must find something is an assertion, an action is not', () => {
  const spec = (body) => `it('x', () => { cy.visit('/'); ${body} });`;
  assert.deepEqual(verdicts('a.cy.js', [
    spec("cy.contains('Welcome');"),
    spec("cy.get('form').find('.error');"),
    spec("cy.findByText('Saved');"),
    spec("cy.wait('@save');"),
    spec("cy.login();"),
    spec("cy.contains('Save').click();"),
    spec("cy.wait(500);"),
    spec(''),
  ]), ['fine', 'fine', 'fine', 'fine', 'unclear', 'found', 'found', 'found']);
});

test('a callback that must be reached is an assertion, one that always is is not', () => {
  assert.deepEqual(verdicts('a.test.js', [
    "it('x', (done) => { bus.on('x', () => done()); bus.emit('x'); });",
    "it('x', (done) => { load((error) => { done(error); }); });",
    "it('x', (done) => { request(app).get('/').end(done); });",
    "it('x', (done) => { load(); done(); });",
    "it('x', (done) => { load(); setTimeout(done, 10); });",
    "it('x', (done) => { load(); setTimeout(() => done(), 10); });",
    "it('x', () => { const done = () => {}; load(done); });",
  ]), ['fine', 'fine', 'fine', 'found', 'found', 'found', 'found']);
});

test('Python browser waits are assertions, and skipped tests are left alone', () => {
  assert.deepEqual(verdicts('test_a.py', [
    'def test_x(driver):\n    WebDriverWait(driver, 5).until(shown("#a"))\n',
    'def test_x(page):\n    page.wait_for_url("**/done")\n',
    'def test_x(page):\n    page.wait_for_timeout(500)\n',
    'import asyncio\nasync def test_x():\n    await asyncio.wait_for(load(), 5)\n',
    '@pytest.mark.skip(reason="later")\ndef test_x():\n    pass\n',
    '@unittest.skip("later")\nclass T(TestCase):\n    def test_x(self):\n        load()\n',
    'def test_x():\n    """Later."""\n    pytest.skip("later")\n    load()\n',
    'def test_x():\n    if windows:\n        pytest.skip("not here")\n    load()\n',
  ]), ['fine', 'fine', 'found', 'found', 'fine', 'fine', 'fine', 'found']);
});

test('finds the usual names and folders of Mocha and node:test', () => {
  const EMPTY = "it('saves', () => { save(); });\n";
  const found = ['test/cart.js', 'tests/deep/cart.mjs', 'spec/cart.js', 'cart_spec.js', 'cart_test.ts', 'cart-test.js', 'test.js'];
  const files = Object.fromEntries(found.map((name) => [name, EMPTY]));
  files['test/helper.js'] = 'module.exports = () => save();\n';
  files['test/fixtures/sample.js'] = EMPTY;
  files['src/cart.js'] = EMPTY;
  const result = audit(files);
  assert.deepEqual(result.findings.map((f) => f.file), [...found].sort());
  assert.equal(result.files, found.length);
});

test('a project with no tests in sight is not called clean', () => {
  inProject({ 'src/cart.js': '' }, (root) => {
    const { status, stderr } = run(root);
    assert.equal(status, 2);
    assert.match(stderr, /no test files here/);
  });
});

test('live-database: accepts the usual ways of staying off real data', () => {
  const uses = "import 'dotenv/config';\nimport { Client } from 'pg';\n";
  const lines = (file, body) => audit({ [file]: body }, '--rule', 'live-database').findings.map((f) => f.line);
  assert.deepEqual(lines('a.test.ts', uses), [1]);
  for (const guard of [
    "if (!process.env.DATABASE_URL.includes('test')) process.exit(1);",
    "assert(process.env.DATABASE_URL.includes('test'));",
    'const db = new Client(process.env.TEST_DATABASE_URL);',
    "process.env.DATABASE_URL = 'postgres://localhost/app';",
  ]) assert.deepEqual(lines('a.test.ts', uses + guard), [], guard);
  const python = 'import os, sqlalchemy\nfrom dotenv import load_dotenv\nload_dotenv()\n';
  assert.deepEqual(lines('test_a.py', python), [3]);
  for (const guard of ['url = os.environ["TEST_DATABASE_URL"]', 'os.environ["DATABASE_URL"] = "sqlite://"']) assert.deepEqual(lines('test_a.py', `${python}${guard}\n`), [], guard);
});

test('reads a byte order mark, and names a file it cannot get through', () => {
  const marked = audit({ 'test_a.py': '\ufeffdef test_x():\n    save()\n', 'a.test.js': "\ufeffit('x', () => { save(); });\n" });
  assert.deepEqual(marked.problems, []);
  assert.equal(marked.findings.length, 2);
  const deep = audit({ 'a.test.js': `it('x', () => { f(${'1+'.repeat(20000)}1); });\n`, 'b.test.js': "it('x', () => { save(); });\n" });
  assert.equal(deep.status, 2);
  assert.deepEqual(deep.problems.map((p) => p.file), ['a.test.js']);
  assert.deepEqual(deep.findings.map((f) => f.file), ['b.test.js']);
});

test('takes a path through a link, and a folder name without its slash', { skip: process.platform === 'win32' && 'links need rights there' }, () => {
  inProject({ 'real/a.test.js': "it('x', () => { save(); });\n", 'e2e/b.test.js': "it('x', () => { save(); });\n" }, (root) => {
    fs.symlinkSync(path.join(root, 'real'), path.join(root, 'link'));
    const { stdout } = run(root, '--format', 'json', path.join(root, 'link'));
    assert.deepEqual(JSON.parse(stdout).findings.map((f) => f.file), ['real/a.test.js']);
    assert.deepEqual(JSON.parse(run(root, '--format', 'json', '--exclude', 'e2e').stdout).findings.map((f) => f.file), ['real/a.test.js']);
  });
});

test('GitHub annotations use the path from the top of the repository', () => {
  inProject({ 'app/a.test.js': "it('x', () => { save(); });\n" }, (root) => {
    execFileSync('git', ['init', '-q'], { cwd: root });
    assert.match(run(path.join(root, 'app'), '--format', 'github').stdout, /^::error file=app\/a\.test\.js,line=1/);
  });
});

test('a reader that closes the pipe early is not an error', { skip: process.platform === 'win32' && 'no sh' }, () => {
  inProject({ 'a.test.js': "it('x', () => { save(); });\n".repeat(3000) }, (root) => {
    const bin = path.join(__dirname, '../bin/catch-bad-tests.cjs');
    const { stderr } = spawnSync('sh', ['-c', `"${process.execPath}" "${bin}" | head -1`], { cwd: root, encoding: 'utf8' });
    assert.equal(stderr, '');
  });
});
