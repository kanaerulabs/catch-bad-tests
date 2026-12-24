'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { audit, inProject, run } = require('./helpers.cjs');

const EMPTY = "it('saves', () => { save(); });\n";
const FULL = "it('saves', () => { expect(save()).toBe(1); });\n";

function git(root, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', stdio: 'pipe' });
}

test('exits 0 when clean, 1 on a finding, 2 when something was not audited', () => {
  assert.equal(audit({ 'a.test.ts': FULL }).status, 0);
  assert.equal(audit({ 'a.test.ts': EMPTY }).status, 1);
  const broken = audit({ 'a.test.ts': EMPTY, 'b.test.ts': "it('x', () => {", 'test_c.py': 'def test_c(:\n' });
  assert.equal(broken.status, 2);
  assert.deepEqual(broken.problems.map((p) => p.file), ['b.test.ts', 'test_c.py']);
  assert.equal(broken.findings.length, 1, 'the rest is still audited');
});

test('refuses input it cannot use instead of calling it clean', () => {
  inProject({ 'a.test.ts': FULL, 'src/a.ts': '', 'notes.md': '' }, (root) => {
    for (const args of [['missing.test.ts'], ['src'], ['notes.md'], ['..'], ['--format', 'xml'], ['--nope'], ['--changed']]) {
      const { status, stderr } = run(root, ...args);
      assert.equal(status, 2, args.join(' '));
      assert.ok(stderr.length > 10, args.join(' '));
    }
  });
});

test('says what to do when Python is missing, only if there are Python tests', () => {
  inProject({ 'a.test.ts': FULL, 'test_a.py': 'def test_a():\n    assert load()\n' }, (root) => {
    const missing = run(root, '--python', 'no-such-python');
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /--python/);
    assert.equal(run(root, '--python', 'no-such-python', '--exclude', '**/*.py').status, 0);
  });
});

test('finds test files by name, and leaves out other people’s code', () => {
  const names = ['a.test.ts', 'b.spec.jsx', 'src/__tests__/c.js', 'd.test.mjs', 'e.test.cts'];
  const other = ['node_modules/x/a.test.js', 'dist/a.test.js', 'src/plain.js', 'types.test.d.ts', 'a/__fixtures__/bad.test.ts'];
  const files = Object.fromEntries([...names, ...other].map((name) => [name, EMPTY]));
  for (const name of ['test_f.py', 'g_test.py', 'app/tests.py']) files[name] = 'def test_x():\n    save()\n';
  files['app/helper.py'] = 'def test_x():\n    save()\n';
  const expected = [...names, 'test_f.py', 'g_test.py', 'app/tests.py'].sort();
  assert.deepEqual(audit(files).findings.map((f) => f.file), expected);
  // The same inside a git repository, where git lists the files.
  inProject({ ...files, '.gitignore': 'node_modules\ndist\n' }, (root) => {
    git(root, 'init', '-q');
    const { stdout } = run(root, '--format', 'json');
    assert.deepEqual(JSON.parse(stdout).findings.map((f) => f.file), expected);
  });
});

test('--exclude takes globs and folders', () => {
  const files = { 'a.test.ts': EMPTY, 'e2e/b.test.ts': EMPTY, 'e2e/deep/c.test.ts': EMPTY };
  const left = (...args) => audit(files, ...args).findings.map((f) => f.file);
  assert.deepEqual(left('--exclude', 'e2e/'), ['a.test.ts']);
  assert.deepEqual(left('--exclude', 'e2e/*'), ['a.test.ts', 'e2e/deep/c.test.ts']);
  assert.deepEqual(left('--exclude', '**/c.test.ts', '--exclude', 'a.*'), ['e2e/b.test.ts']);
});

test('--changed audits committed, uncommitted, renamed and new tests, and nothing else', () => {
  inProject({ 'old.test.ts': EMPTY, 'edited.test.ts': FULL, 'moved.test.ts': `${EMPTY}// padding so git sees the rename\n// more padding\n`, 'gone.test.ts': EMPTY }, (root) => {
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'base');
    git(root, 'checkout', '-qb', 'work');
    fs.writeFileSync(path.join(root, 'committed.test.ts'), EMPTY);
    git(root, 'mv', 'moved.test.ts', 'renamed.test.ts');
    git(root, 'rm', '-q', 'gone.test.ts');
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'work');
    fs.writeFileSync(path.join(root, 'edited.test.ts'), EMPTY);
    fs.writeFileSync(path.join(root, 'new.test.ts'), EMPTY);
    const files = (...args) => JSON.parse(run(root, '--format', 'json', '--changed', ...args).stdout).findings.map((f) => f.file);
    assert.deepEqual(files(), ['committed.test.ts', 'edited.test.ts', 'new.test.ts', 'renamed.test.ts']);
    assert.deepEqual(files('main'), files());
    const unknown = run(root, '--changed', 'no-such-branch');
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /no-such-branch/);
  });
});

test('an allowance needs a known rule and a reason, and covers only its test', () => {
  const marked = (note) => `it('a', () => {\n  // catch-bad-tests: ${note}\n  save();\n});\n${EMPTY}`;
  const lines = (note) => audit({ 'a.test.ts': marked(note) }).findings.map((f) => f.line);
  assert.deepEqual(lines('allow zero-assertion -- the compiler is the check here'), [5]);
  assert.deepEqual(lines('allow zero-assertion — the compiler is the check here'), [5]);
  assert.deepEqual(lines('allow-file zero-assertion -- the compiler is the check here'), []);
  assert.deepEqual(lines('allow mock-echo -- the compiler is the check here'), [1, 5]);
  assert.deepEqual(lines('allow zero-assertion'), [1, 5]);
  const { notes } = audit({ 'a.test.ts': marked('allow no-such-rule -- the compiler is the check') });
  assert.match(notes[0], /no such rule/);
  const python = audit({ 'test_a.py': '# catch-bad-tests: allow zero-assertion -- importing is the check\ndef test_import():\n    import app\n' });
  assert.equal(python.status, 0);
  assert.equal(python.allowed, 1);
});

test('prints for people, for machines and for GitHub', () => {
  inProject({ 'a.test.ts': `${EMPTY}it('never throws', () => { save(); });\n` }, (root) => {
    const text = run(root).stdout;
    assert.match(text, /^a\.test\.ts:1 {2}zero-assertion\n/);
    assert.match(text, /1 test file: 1 finding, 1 not judged \(--unclear lists them\)\n$/);
    assert.match(run(root, '--unclear').stdout, /a\.test\.ts:2 {2}not judged/);
    const github = run(root, '--format', 'github').stdout;
    assert.match(github, /^::error file=a\.test\.ts,line=1,title=zero-assertion::/);
    assert.match(github, /1 test file: 1 finding/);
  });
});

test('never runs or imports the code it reads', () => {
  const trap = (file) => `require('fs').writeFileSync(${JSON.stringify(file)}, '');\n`;
  inProject({ 'json.py': 'open("ran", "w")\n', 'conftest.py': 'open("ran", "w")\n', 'a.test.js': `${trap('ran')}${FULL}`, 'test_a.py': 'open("ran", "w")\ndef test_a():\n    assert load()\n' }, (root) => {
    const bin = path.join(__dirname, '../bin/catch-bad-tests.cjs');
    const { status } = spawnSync(process.execPath, [bin], { cwd: root });
    assert.equal(status, 0);
    assert.equal(fs.existsSync(path.join(root, 'ran')), false);
  });
});
